// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { IClearanceAuction } from "./interfaces/IClearanceAuction.sol";

/// @title ClearanceReactive
/// @notice Subscribes once to the auction's `AnswerUpdated` log and requests the settlement callback.
/// @dev Filtering lives here. `react` returns on anything that is not the armed auction's origin event.
///      The callback timestamp does not exist yet, so the bound comparison stays on the executor.
contract ClearanceReactive is AbstractReactive, Ownable2Step {
    /// @dev `keccak256("AnswerUpdated(int256,uint256,uint256)")`.
    uint256 public constant ANSWER_UPDATED_TOPIC =
        0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f;

    struct Origin {
        uint256 originMs;
        uint256 blockNumber;
        uint256 txHash;
        bool seen;
    }

    error ZeroAddress();
    error AlreadyArmed();
    error NotReady();
    error GasLimitOutOfRange();

    event Armed(address indexed auction, uint256 originChainId);
    event Reaction(uint256 indexed auctionId, uint256 originMs, uint256 originBlock, uint256 originTxHash);

    uint256 public immutable originChainId;

    address public auction;
    bool public armed;
    uint64 public gasLimit = 2_000_000;

    mapping(uint256 auctionId => Origin origin) public origins;

    constructor(address initialOwner_, uint256 originChainId_) payable Ownable(initialOwner_) {
        if (initialOwner_ == address(0)) revert ZeroAddress();
        originChainId = originChainId_;
    }

    /// @notice Points at the auction and subscribes once. Deploy the auction with this contract's address first.
    function setAuction(address auction_) external onlyOwner {
        if (armed) revert AlreadyArmed();
        if (auction_ == address(0)) revert ZeroAddress();
        auction = auction_;
        armed = true;
        SYSTEM.subscribe(
            originChainId, auction_, ANSWER_UPDATED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE
        );
        emit Armed(auction_, originChainId);
    }

    function setGasLimit(uint64 gasLimit_) external onlyOwner {
        if (gasLimit_ < 250_000 || gasLimit_ > 8_000_000) revert GasLimitOutOfRange();
        gasLimit = gasLimit_;
    }

    function coverDebt() external {
        _coverDebt();
    }

    /// @notice Asks for the callback again after a delivered `react` whose callback did not settle.
    function retry(uint256 auctionId) external onlyOwner {
        Origin memory origin = origins[auctionId];
        if (!armed || !origin.seen) revert NotReady();
        _request(auctionId, origin.originMs, origin.blockNumber, origin.txHash);
    }

    /// @inheritdoc IReactive
    function react(LogRecord calldata log_) external override onlySystem {
        if (!armed) return;
        if (log_.chainId != originChainId) return;
        if (log_.contractAddress != auction) return;
        if (log_.topic0 != ANSWER_UPDATED_TOPIC) return;
        if (log_.opCode != 3) return;
        if (log_.data.length != 32) return;

        uint256 auctionId = log_.topic2;
        if (auctionId == 0) return;
        if (origins[auctionId].seen) return;

        uint256 originMs = abi.decode(log_.data, (uint256));
        if (originMs == 0) return;

        origins[auctionId] =
            Origin({ originMs: originMs, blockNumber: log_.blockNumber, txHash: log_.txHash, seen: true });

        emit Reaction(auctionId, originMs, log_.blockNumber, log_.txHash);
        _request(auctionId, originMs, log_.blockNumber, log_.txHash);
    }

    function _request(uint256 auctionId, uint256 originMs, uint256 originBlock, uint256 originTxHash) internal {
        bytes memory payload = abi.encodeWithSelector(
            IClearanceAuction.settle.selector, address(0), auctionId, originMs, originBlock, originTxHash
        );
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: originChainId,
                recipient: auction,
                gasLimit: gasLimit,
                payload: payload
            })
        );
    }
}
