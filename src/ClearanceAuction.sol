// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Address } from "@openzeppelin/contracts/utils/Address.sol";
import { IBaseTime } from "./interfaces/IBaseTime.sol";
import { IClearanceAuction } from "./interfaces/IClearanceAuction.sol";

/// @title BondVault
/// @notice Holds bond ETH outside the callback contract so proxy `pay()` cannot spend it.
contract BondVault {
    error NotAuction();
    error TransferFailed();

    address public immutable auction;

    constructor() {
        auction = msg.sender;
    }

    receive() external payable {
        if (msg.sender != auction) revert NotAuction();
    }

    function payout(address to, uint256 amount) external {
        if (msg.sender != auction) revert NotAuction();
        Address.sendValue(payable(to), amount);
    }
}

/// @title ClearanceAuction
/// @notice One continuous latency feed. A short betting window, then a self-measured reactive loop.
/// @dev The origin event is `AnswerUpdated(int256,uint256,uint256)`, the same shape Chainlink emits.
///      This contract is the emitter. `updatedAt` is `BaseTime.timestampMs()` of `closeWindow`, not a
///      seconds timestamp and not a Chainlink update. The measured latency is the print. A stake is a
///      choice that the next print moves up or down from the last one.
///      A win pays stake times a multiplier of 1, 2, 3, or 16. Profit above the stake is reserved from the house.
///      The stake is spent from the player's open credit first, and new ETH covers only the rest. A loss keeps that
///      stake in the house. A flat or first print returns it.
///      Settlement credits every balance and stops. The next round opens only after
///      `advance`, once the result pause has elapsed.
contract ClearanceAuction is IClearanceAuction, AbstractCallback, Ownable2Step, ReentrancyGuard {
    uint256 public constant MAX_BONDS = 32;
    uint64 public constant RESULT_PAUSE = 2;
    address public constant BASE_TIME = 0x4200000000000000000000000000000000000030;

    enum Phase {
        Empty,
        Open,
        Settled,
        Refunded
    }

    struct Bond {
        address bidder;
        bool up;
        uint8 multiplier;
        uint256 amount;
    }

    struct Loop {
        Phase phase;
        bool released;
        uint64 windowEnd;
        uint256 pot;
        uint256 bondCount;
        address winner;
        uint64 winningBoundMs;
        uint256 measuredLatencyMs;
        uint256 originMs;
        uint256 settledAtMs;
        uint256 originBlock;
        uint256 originTxHash;
        uint64 windowStart;
    }

    error ZeroAddress();
    error NotOpen();
    error AlreadyReleased();
    error WindowOpen();
    error WindowClosed();
    error WindowPaused();
    error NotSettled();
    error WindowOutOfRange();
    error BondTooSmall();
    error LoopFull();
    error NothingToWithdraw();
    error BadMultiplier();
    error HouseShort();
    error PaymentMismatch();

    /// @notice Chainlink-shaped origin. `roundId` is the loop id. `updatedAt` is origin `timestampMs`.
    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);

    event WindowOpened(uint256 indexed loopId, uint64 windowEnd);
    event BondPosted(uint256 indexed loopId, address indexed bidder, bool up, uint8 multiplier, uint256 amount);
    event HouseFunded(address indexed from, uint256 amount);
    event HouseWithdrawn(address indexed to, uint256 amount);
    event Released(uint256 indexed loopId, uint256 originMs, uint256 originBlock);
    event AuctionSettled(
        uint256 indexed loopId, address indexed winner, uint64 winningBoundMs, uint256 measuredLatencyMs
    );
    event AuctionRefunded(uint256 indexed loopId, uint256 measuredLatencyMs);
    event Withdrawn(address indexed account, uint256 amount);

    BondVault public immutable vault;

    uint256 public loopCount;
    uint64 public bettingWindow = 5;
    uint256 public minBond = 0.0005 ether;
    uint256 public locked;
    uint256 public claimable;
    /// @notice House ETH that is not reserved for an open bet's profit.
    uint256 public house;
    /// @notice Profit reserved from the house for bets that are still open.
    uint256 public reserved;

    mapping(uint256 loopId => Loop loop_) internal _loops;
    mapping(uint256 loopId => mapping(uint256 index => Bond bond)) internal _bonds;
    mapping(address account => uint256 amount) public withdrawable;

    constructor(IPayable callbackProxy_, address callbackSender_, address initialOwner_)
        payable
        AbstractCallback(callbackProxy_, callbackSender_)
        Ownable(initialOwner_)
    {
        if (address(callbackProxy_) == address(0) || callbackSender_ == address(0)) revert ZeroAddress();
        vault = new BondVault();
        _open(block.timestamp);
    }

    function setMinBond(uint256 minBond_) external onlyOwner {
        minBond = minBond_;
    }

    /// @notice Seconds the next windows stay open. The window already running keeps its `windowEnd`.
    function setBettingWindow(uint64 seconds_) external onlyOwner {
        if (seconds_ < 1 || seconds_ > 120) revert WindowOutOfRange();
        bettingWindow = seconds_;
    }

    /// @notice Sends this contract's own ETH (the callback reserve) to cover proxy debt. The house sits in the vault.
    function coverDebt() external {
        _coverDebt();
    }

    /// @notice Adds ETH to the house. This is the money that pays profit above a winning stake.
    function fundHouse() external payable nonReentrant {
        if (msg.value == 0) revert BondTooSmall();
        house += msg.value;
        Address.sendValue(payable(address(vault)), msg.value);
        emit HouseFunded(msg.sender, msg.value);
    }

    /// @notice Owner withdrawal of house surplus. Reserved profit and player credit stay in the vault.
    function withdrawHouse(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount > house) revert HouseShort();
        house -= amount;
        vault.payout(to, amount);
        emit HouseWithdrawn(to, amount);
    }

    /// @notice Sends this contract's callback reserve. It cannot reach the vault.
    function withdrawReserve(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        Address.sendValue(payable(to), amount);
    }

    /// @notice Stakes `amount` on the open window. `up` says the next print is higher. `multiplier` is 1, 2, 3, or 16.
    /// @dev Open credit is spent first. `msg.value` must be the part of `amount` that credit does not cover.
    function postBond(bool up, uint8 multiplier, uint256 amount) external payable nonReentrant {
        uint256 loopId = loopCount;
        Loop storage loop_ = _loops[loopId];
        if (loop_.released) revert AlreadyReleased();
        if (loop_.phase != Phase.Open) revert NotOpen();
        if (block.timestamp < loop_.windowStart) revert WindowPaused();
        if (block.timestamp >= loop_.windowEnd) revert WindowClosed();
        if (amount == 0 || amount < minBond) revert BondTooSmall();
        if (loop_.bondCount == MAX_BONDS) revert LoopFull();
        uint256 fromCredit = withdrawable[msg.sender];
        if (fromCredit > amount) fromCredit = amount;
        if (msg.value != amount - fromCredit) revert PaymentMismatch();
        uint256 profit = _profit(amount, multiplier);
        if (profit > house) revert HouseShort();

        if (fromCredit != 0) {
            withdrawable[msg.sender] -= fromCredit;
            claimable -= fromCredit;
        }
        house -= profit;
        reserved += profit;
        locked += amount;
        loop_.pot += amount;
        _bonds[loopId][loop_.bondCount] = Bond({
            bidder: msg.sender,
            up: up,
            multiplier: multiplier,
            amount: amount
        });
        loop_.bondCount += 1;

        if (msg.value != 0) Address.sendValue(payable(address(vault)), msg.value);
        emit BondPosted(loopId, msg.sender, up, multiplier, amount);
    }

    /// @notice Emits the origin when the window has elapsed, with or without stakes.
    /// @dev Anyone may call. The origin is this contract's `AnswerUpdated`, with `BaseTime.timestampMs()`
    ///      in the data word. An empty window still prints, so the feed moves for every participant.
    function closeWindow() external {
        uint256 loopId = loopCount;
        Loop storage loop_ = _loops[loopId];
        if (loop_.released) revert AlreadyReleased();
        if (loop_.phase != Phase.Open) revert NotOpen();
        if (block.timestamp < loop_.windowEnd) revert WindowOpen();

        uint256 originMs = uint256(IBaseTime(BASE_TIME).timestampMs());
        loop_.released = true;
        loop_.originMs = originMs;
        loop_.originBlock = block.number;

        emit AnswerUpdated(int256(uint256(loopId)), loopId, originMs);
        emit Released(loopId, originMs, block.number);
    }

    /// @notice Settles the auction in the callback transaction and records `timestampMs` latency.
    /// @dev Returns, rather than reverting, when the auction is already closed or the payload does not
    ///      match the release this contract recorded. A revert would still be billed as a failed callback.
    function settle(
        address reactiveSender_,
        uint256 auctionId,
        uint256 originMs,
        uint256 originBlock,
        uint256 originTxHash
    ) external override nonReentrant onlyServiceProvider onlyCallbackSender(reactiveSender_) {
        Loop storage loop_ = _loops[auctionId];
        if (loop_.phase != Phase.Open || !loop_.released) return;
        if (originMs != loop_.originMs || originBlock != loop_.originBlock) return;

        uint256 nowMs = uint256(IBaseTime(BASE_TIME).timestampMs());
        if (nowMs < originMs) return;

        uint256 latency = nowMs - originMs;
        uint256 count = loop_.bondCount;
        loop_.pot = 0;
        loop_.measuredLatencyMs = latency;
        loop_.settledAtMs = nowMs;
        loop_.originTxHash = originTxHash;

        if (!_payBook(auctionId, count, latency)) {
            loop_.phase = Phase.Refunded;
            emit AuctionRefunded(auctionId, latency);
        }
    }

    /// @dev Pays winners `stake * multiplier` and keeps losing stakes in the house.
    ///      Returns false when the round is a push: no prior line, or a flat print.
    function _payBook(uint256 auctionId, uint256 count, uint256 latency) internal returns (bool decided) {
        if (count == 0) return false;
        bool push = auctionId == 1 || _loops[auctionId - 1].settledAtMs == 0;
        if (!push && latency == _loops[auctionId - 1].measuredLatencyMs) push = true;
        if (push) {
            _returnStakes(auctionId, count);
            return false;
        }

        bool upWon = latency > _loops[auctionId - 1].measuredLatencyMs;
        for (uint256 i = 0; i < count; ++i) {
            Bond storage bond = _bonds[auctionId][i];
            uint256 profit = bond.amount * (uint256(bond.multiplier) - 1);
            reserved -= profit;
            locked -= bond.amount;
            if (bond.up == upWon) {
                withdrawable[bond.bidder] += bond.amount + profit;
                claimable += bond.amount + profit;
            } else {
                house += bond.amount + profit;
            }
        }
        Loop storage loop_ = _loops[auctionId];
        loop_.winningBoundMs = upWon ? 1 : 0;
        loop_.phase = Phase.Settled;
        emit AuctionSettled(auctionId, address(0), loop_.winningBoundMs, latency);
        decided = true;
    }

    /// @dev Gross profit above the stake. The multiplier is the amount a win pays, divided by the stake.
    function _profit(uint256 amount, uint8 multiplier) internal pure returns (uint256 profit) {
        if (multiplier != 1 && multiplier != 2 && multiplier != 3 && multiplier != 16) revert BadMultiplier();
        profit = amount * (uint256(multiplier) - 1);
    }

    /// @notice Opens the next betting window after a settled round has been on screen for `RESULT_PAUSE`.
    function advance() external {
        uint256 loopId = loopCount;
        Loop storage loop_ = _loops[loopId];
        if (loop_.phase != Phase.Settled && loop_.phase != Phase.Refunded) revert NotSettled();
        if (block.timestamp < loop_.settledAtMs / 1000 + RESULT_PAUSE) revert WindowPaused();
        _open(block.timestamp);
    }

    function withdraw() external nonReentrant {
        uint256 amount = withdrawable[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        withdrawable[msg.sender] = 0;
        claimable -= amount;
        vault.payout(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function phaseOf(uint256 loopId) external view returns (Phase) {
        return _loops[loopId].phase;
    }

    function getLoop(uint256 loopId) external view returns (Loop memory) {
        return _loops[loopId];
    }

    function getBonds(uint256 loopId)
        external
        view
        returns (address[] memory bidders, bool[] memory ups, uint8[] memory multipliers, uint256[] memory amounts)
    {
        uint256 count = _loops[loopId].bondCount;
        bidders = new address[](count);
        ups = new bool[](count);
        multipliers = new uint8[](count);
        amounts = new uint256[](count);
        for (uint256 i = 0; i < count; ++i) {
            Bond storage bond = _bonds[loopId][i];
            bidders[i] = bond.bidder;
            ups[i] = bond.up;
            multipliers[i] = bond.multiplier;
            amounts[i] = bond.amount;
        }
    }

    function clockMs() external view returns (uint256) {
        return uint256(IBaseTime(BASE_TIME).timestampMs());
    }

    function _open(uint256 start) internal {
        uint256 loopId = ++loopCount;
        Loop storage loop_ = _loops[loopId];
        loop_.phase = Phase.Open;
        loop_.windowStart = uint64(start);
        loop_.windowEnd = uint64(start + bettingWindow);
        emit WindowOpened(loopId, loop_.windowEnd);
    }

    /// @dev Returns each stake and releases its reserved profit back to the house.
    function _returnStakes(uint256 loopId, uint256 count) internal {
        for (uint256 i = 0; i < count; ++i) {
            Bond storage bond = _bonds[loopId][i];
            uint256 profit = bond.amount * (uint256(bond.multiplier) - 1);
            reserved -= profit;
            house += profit;
            locked -= bond.amount;
            withdrawable[bond.bidder] += bond.amount;
            claimable += bond.amount;
        }
    }
}
