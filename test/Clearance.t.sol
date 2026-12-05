// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {ClearanceAuction} from "../src/ClearanceAuction.sol";
import {ClearanceReactive} from "../src/ClearanceReactive.sol";
import {BaseTimeStub} from "../src/dev/BaseTimeStub.sol";
import {SystemStub} from "./SystemStub.sol";
import {IClearanceAuction} from "../src/interfaces/IClearanceAuction.sol";

contract ClearanceTest is Test {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant BASE_TIME = 0x4200000000000000000000000000000000000030;
    uint256 internal constant TOPIC = 0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f;

    ClearanceAuction internal auction;
    ClearanceReactive internal reactive;
    address payable internal proxy;
    address internal alice;
    address internal bob;
    address internal carol;

    function setUp() public {
        proxy = payable(makeAddr("callbackProxy"));
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        carol = makeAddr("carol");

        BaseTimeStub clock = new BaseTimeStub();
        SystemStub system = new SystemStub();
        vm.etch(BASE_TIME, address(clock).code);
        vm.etch(SYSTEM, address(system).code);

        reactive = new ClearanceReactive(address(this), 84532);
        auction = new ClearanceAuction(IPayable(proxy), address(reactive), address(this));
        reactive.setAuction(address(auction));
        vm.deal(address(this), 100 ether);
        auction.fundHouse{value: 100 ether}();

        assertEq(SystemStub(payable(SYSTEM)).subscriptions(), 1);
    }

    function test_answerUpdatedTopic_matchesChainlink() public view {
        assertEq(reactive.ANSWER_UPDATED_TOPIC(), uint256(keccak256("AnswerUpdated(int256,uint256,uint256)")));
        assertEq(reactive.ANSWER_UPDATED_TOPIC(), TOPIC);
    }

    function test_depositCreatesWithdrawableBetCredit() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.deposit{value: 1 ether}();

        assertEq(auction.withdrawable(alice), 1 ether);
        assertEq(auction.claimable(), 1 ether);
        assertEq(address(auction.vault()).balance, 101 ether);

        vm.prank(alice);
        auction.postBond(true, 2, 0.5 ether);
        assertEq(auction.withdrawable(alice), 0.5 ether);
        assertEq(auction.claimable(), 0.5 ether);
        assertEq(auction.locked(), 0.5 ether);
    }

    function test_sessionKeyPlacesBetFromDepositedCredit() public {
        uint256 sessionPrivateKey = 0xA11CE;
        address sessionKey = vm.addr(sessionPrivateKey);
        uint256 deadline = block.timestamp + 1 hours;
        uint64 expiresAt = uint64(deadline + 1 hours);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.depositAndAuthorizeSession{value: 1 ether}(sessionKey, 0.5 ether, 1 ether, expiresAt);

        bytes memory signature = _signSessionBet(sessionPrivateKey, alice, 1, true, 2, 0.5 ether, 0);
        vm.prank(bob);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 0, deadline, signature);

        (address[] memory bidders,,,) = auction.getBonds(1);
        assertEq(bidders[0], alice);
        assertEq(auction.withdrawable(alice), 0.5 ether);
        assertEq(auction.sessionNonces(alice, sessionKey), 1);
        (,, uint128 spent,) = auction.sessionKeys(alice, sessionKey);
        assertEq(spent, 0.5 ether);
    }

    function test_sessionKeyCanBeAuthorizedAgainstExistingCredit() public {
        uint256 sessionPrivateKey = 0xA11CE;
        address sessionKey = vm.addr(sessionPrivateKey);
        uint256 deadline = block.timestamp + 1 hours;
        uint64 expiresAt = uint64(deadline + 1 hours);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.deposit{value: 1 ether}();
        vm.prank(alice);
        auction.authorizeSessionKey(sessionKey, 0.5 ether, 1 ether, expiresAt);

        bytes memory signature = _signSessionBet(sessionPrivateKey, alice, 1, true, 2, 0.5 ether, 0);
        vm.prank(bob);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 0, deadline, signature);

        assertEq(auction.withdrawable(alice), 0.5 ether);
        assertEq(auction.sessionNonces(alice, sessionKey), 1);
    }

    function test_sessionKeyCannotExceedTotalLimit() public {
        uint256 sessionPrivateKey = 0xA11CE;
        address sessionKey = vm.addr(sessionPrivateKey);
        uint256 deadline = block.timestamp + 1 hours;
        uint64 expiresAt = uint64(deadline + 1 hours);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.depositAndAuthorizeSession{value: 1 ether}(sessionKey, 0.5 ether, 0.5 ether, expiresAt);

        bytes memory signature = _signSessionBet(sessionPrivateKey, alice, 1, true, 2, 0.5 ether, 0);
        vm.prank(bob);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 0, deadline, signature);

        bytes memory nextSignature = _signSessionBet(sessionPrivateKey, alice, 1, true, 2, 0.5 ether, 1);
        vm.prank(bob);
        vm.expectRevert(ClearanceAuction.SessionLimitExceeded.selector);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 1, deadline, nextSignature);
        assertEq(auction.sessionNonces(alice, sessionKey), 1);
    }

    function test_revokedSessionKeyCannotPlaceBet() public {
        uint256 sessionPrivateKey = 0xA11CE;
        address sessionKey = vm.addr(sessionPrivateKey);
        uint256 deadline = block.timestamp + 1 hours;
        uint64 expiresAt = uint64(deadline + 1 hours);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.depositAndAuthorizeSession{value: 1 ether}(sessionKey, 0.5 ether, 1 ether, expiresAt);
        vm.prank(alice);
        auction.revokeSessionKey(sessionKey);

        bytes memory signature = _signSessionBet(sessionPrivateKey, alice, 1, true, 2, 0.5 ether, 0);
        vm.prank(bob);
        vm.expectRevert(ClearanceAuction.SessionInactive.selector);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 0, deadline, signature);
    }

    function test_revert_sessionBetWithWrongSigner() public {
        uint256 sessionPrivateKey = 0xA11CE;
        address sessionKey = vm.addr(sessionPrivateKey);
        uint256 deadline = block.timestamp + 1 hours;
        uint64 expiresAt = uint64(deadline + 1 hours);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        auction.depositAndAuthorizeSession{value: 1 ether}(sessionKey, 0.5 ether, 1 ether, expiresAt);

        bytes memory signature = _signSessionBet(0xB0B, alice, 1, true, 2, 0.5 ether, 0);
        vm.prank(bob);
        vm.expectRevert(ClearanceAuction.InvalidSessionSignature.selector);
        auction.postBondFor(alice, sessionKey, true, 2, 0.5 ether, 0, deadline, signature);
    }

    function test_revert_unauthorizedCaller() public {
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, proxy));
        vm.prank(alice);
        auction.settle(address(reactive), 1, 1, 1, 1);
    }

    function test_revert_wrongReactiveAddress() public {
        address wrong = makeAddr("wrongReactive");
        vm.expectRevert(
            abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, wrong, address(reactive))
        );
        vm.prank(proxy);
        auction.settle(wrong, 1, 1, 1, 1);
    }

    function test_revert_reactUnauthorized() public {
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, SYSTEM));
        vm.prank(alice);
        reactive.react(_originLog(1, 1, block.number));
    }

    function test_winningBound() public {
        _print(800);
        _bond(alice, true, 1 ether);
        _bond(bob, false, 2 ether);
        (uint256 id, uint256 originMs) = _releaseOpen();
        _settleAt(id, originMs, 1200);

        ClearanceAuction.Loop memory book = auction.getLoop(id);
        assertEq(uint8(book.phase), uint8(ClearanceAuction.Phase.Settled));
        assertEq(book.winningBoundMs, 1);
        assertEq(book.measuredLatencyMs, 1200);
        assertEq(
            auction.house() + auction.reserved() + auction.locked() + auction.claimable(),
            address(auction.vault()).balance
        );
        assertEq(_withdraw(alice), 2 ether);
        assertEq(auction.withdrawable(bob), 0);
        assertEq(auction.house(), 101 ether);
    }

    function test_losingBounds_areRefunded() public {
        _print(800);
        _bond(alice, true, 1 ether);
        _bond(bob, false, 2 ether);
        (uint256 id, uint256 originMs) = _releaseOpen();
        _settleAt(id, originMs, 400);

        assertEq(auction.withdrawable(alice), 0);
        assertEq(_withdraw(bob), 4 ether);
        assertEq(auction.house(), 99 ether);
    }

    function test_fullRefund_whenNothingQualifies() public {
        _print(800);
        _bond(alice, true, 1 ether);
        _bond(bob, false, 2 ether);
        (uint256 id, uint256 originMs) = _releaseOpen();
        _settleAt(id, originMs, 800);

        ClearanceAuction.Loop memory book = auction.getLoop(id);
        assertEq(uint8(book.phase), uint8(ClearanceAuction.Phase.Refunded));
        assertEq(book.winner, address(0));
        assertEq(book.measuredLatencyMs, 800);
        assertEq(_withdraw(alice), 1 ether);
        assertEq(_withdraw(bob), 2 ether);
        assertEq(auction.house(), 100 ether);
    }

    function test_losingStakeIsKept() public {
        _print(800);
        _bond(alice, true, 1 ether);
        (uint256 id, uint256 originMs) = _releaseOpen();
        _settleAt(id, originMs, 400);

        assertEq(uint8(auction.getLoop(id).phase), uint8(ClearanceAuction.Phase.Settled));
        assertEq(auction.withdrawable(alice), 0);
        assertEq(auction.house(), 101 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.NothingToWithdraw.selector);
        auction.withdraw();
    }

    function test_lossSpendsCredit() public {
        _print(800);
        _bond(alice, true, 1 ether);
        (uint256 wonId, uint256 wonOrigin) = _releaseOpen();
        _settleAt(wonId, wonOrigin, 1200);
        vm.warp(auction.getLoop(wonId).settledAtMs / 1000 + 2);
        auction.advance();

        assertEq(auction.withdrawable(alice), 2 ether);
        uint256 houseBefore = auction.house();

        vm.prank(alice);
        auction.postBond(false, 2, 1 ether);

        assertEq(auction.withdrawable(alice), 1 ether);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.PaymentMismatch.selector);
        auction.postBond{value: 1 ether}(true, 2, 1 ether);

        (uint256 lostId, uint256 lostOrigin) = _releaseOpen();
        _settleAt(lostId, lostOrigin, 1600);

        assertEq(auction.withdrawable(alice), 1 ether);
        assertEq(auction.house(), houseBefore + 1 ether);
        assertEq(
            auction.house() + auction.reserved() + auction.locked() + auction.claimable(),
            address(auction.vault()).balance
        );
    }

    function test_revert_bondBelowMinimum() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.BondTooSmall.selector);
        auction.postBond{value: 0.0004 ether}(true, 2, 0.0004 ether);
    }

    function test_unbackedMultiplierReverts() public {
        vm.deal(alice, 10 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.HouseShort.selector);
        auction.postBond{value: 10 ether}(true, 16, 10 ether);
    }

    function test_withdrawHouseLeavesReservedProfit() public {
        _bond(alice, true, 1 ether);
        auction.withdrawHouse(alice, 99 ether);
        vm.expectRevert(ClearanceAuction.HouseShort.selector);
        auction.withdrawHouse(address(this), 1 ether);
        assertEq(auction.house(), 0);
        assertEq(auction.reserved(), 1 ether);
    }

    function test_react_ignoresUnrelatedLogs() public {
        (uint256 id, uint256 originMs) = _openThree();
        uint256 originBlock = auction.getLoop(id).originBlock;
        SystemStub system = SystemStub(payable(SYSTEM));

        IReactive.LogRecord memory wrongContract = _originLog(id, originMs, originBlock);
        wrongContract.contractAddress = makeAddr("otherEmitter");
        vm.prank(SYSTEM);
        reactive.react(wrongContract);
        assertEq(system.calls(), 0, "wrong contract");

        IReactive.LogRecord memory wrongTopic = _originLog(id, originMs, originBlock);
        wrongTopic.topic0 = uint256(keccak256("SomethingElse()"));
        vm.prank(SYSTEM);
        reactive.react(wrongTopic);
        assertEq(system.calls(), 0, "wrong topic");

        IReactive.LogRecord memory wrongOpcode = _originLog(id, originMs, originBlock);
        wrongOpcode.opCode = 1;
        vm.prank(SYSTEM);
        reactive.react(wrongOpcode);
        assertEq(system.calls(), 0, "wrong opcode");

        IReactive.LogRecord memory shortData = _originLog(id, originMs, originBlock);
        shortData.data = "";
        shortData.opCode = 3;
        vm.prank(SYSTEM);
        reactive.react(shortData);
        assertEq(system.calls(), 0, "short data");

        vm.prank(SYSTEM);
        reactive.react(_originLog(id, originMs, originBlock));
        assertEq(system.calls(), 1);

        vm.prank(SYSTEM);
        reactive.react(_originLog(id, originMs, originBlock));
        assertEq(system.calls(), 1, "duplicate");
    }

    function test_loop_addressZeroThenTightestBound() public {
        (uint256 id, uint256 originMs) = _openThree();
        uint256 originBlock = auction.getLoop(id).originBlock;

        vm.prank(SYSTEM);
        reactive.react(_originLog(id, originMs, originBlock));

        bytes memory payload = SystemStub(payable(SYSTEM)).payload();
        assertEq(bytes4(payload), IClearanceAuction.settle.selector);
        (address injected, uint256 decodedId, uint256 decodedMs, uint256 decodedBlock, uint256 decodedTx) =
            _decodeSettle(payload);
        assertEq(injected, address(0));
        assertEq(decodedId, id);
        assertEq(decodedMs, originMs);
        assertEq(decodedBlock, originBlock);
        assertEq(SystemStub(payable(SYSTEM)).recipient(), address(auction));
        assertEq(SystemStub(payable(SYSTEM)).chainId(), 84532);

        _setClock(1_700_000_000, 800);
        vm.prank(proxy);
        auction.settle(address(reactive), decodedId, decodedMs, decodedBlock, decodedTx);

        ClearanceAuction.Loop memory book = auction.getLoop(id);
        assertEq(uint8(book.phase), uint8(ClearanceAuction.Phase.Refunded));
        assertEq(book.measuredLatencyMs, 800);
        assertEq(book.originTxHash, decodedTx);
    }

    function test_revert_closeBeforeWindow() public {
        vm.expectRevert(ClearanceAuction.WindowOpen.selector);
        auction.closeWindow();
    }

    function test_revert_betAfterWindow() public {
        vm.warp(auction.getLoop(1).windowEnd);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.WindowClosed.selector);
        auction.postBond{value: 1 ether}(true, 2, 1 ether);
    }

    function test_anyoneClosesWindow() public {
        _bond(alice, true, 1 ether);
        vm.warp(auction.getLoop(1).windowEnd);
        vm.prank(alice);
        auction.closeWindow();

        ClearanceAuction.Loop memory book = auction.getLoop(1);
        assertTrue(book.released);
        assertEq(book.originMs, uint256(BaseTimeStub(BASE_TIME).timestampMs()));
        assertEq(book.originBlock, block.number);
        assertEq(auction.loopCount(), 1);
    }

    function test_emptyWindowStillPrints() public {
        vm.warp(auction.getLoop(1).windowEnd);
        auction.closeWindow();

        ClearanceAuction.Loop memory book = auction.getLoop(1);
        assertEq(auction.loopCount(), 1);
        assertTrue(book.released);
        assertEq(book.bondCount, 0);
        assertEq(book.originMs, uint256(BaseTimeStub(BASE_TIME).timestampMs()));

        _settleAt(1, book.originMs, 800);
        assertEq(uint8(auction.getLoop(1).phase), uint8(ClearanceAuction.Phase.Refunded));
        assertEq(auction.getLoop(1).measuredLatencyMs, 800);

        vm.warp(auction.getLoop(1).settledAtMs / 1000 + 2);
        auction.advance();
        assertEq(auction.loopCount(), 2);
        assertEq(auction.getLoop(2).windowStart, uint64(block.timestamp));
        assertEq(auction.getLoop(2).windowEnd, uint64(block.timestamp + 5));
    }

    function test_revert_betAndCloseWhileInFlight() public {
        _openThree();
        vm.expectRevert(ClearanceAuction.AlreadyReleased.selector);
        auction.closeWindow();
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.AlreadyReleased.selector);
        auction.postBond{value: 1 ether}(true, 2, 1 ether);
    }

    function test_nextWindowOpensOnSettle() public {
        (uint256 id, uint256 originMs) = _openThree();
        _settleAt(id, originMs, 800);

        assertEq(auction.loopCount(), 1);
        assertEq(uint8(auction.getLoop(1).phase), uint8(ClearanceAuction.Phase.Refunded));
        vm.expectRevert(ClearanceAuction.WindowPaused.selector);
        auction.advance();

        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ClearanceAuction.AlreadyReleased.selector);
        auction.postBond{value: 1 ether}(true, 2, 1 ether);

        vm.warp(auction.getLoop(1).settledAtMs / 1000 + 2);
        auction.advance();

        assertEq(auction.loopCount(), 2);
        ClearanceAuction.Loop memory next = auction.getLoop(2);
        assertEq(uint8(next.phase), uint8(ClearanceAuction.Phase.Open));
        assertFalse(next.released);
        assertEq(next.windowStart, uint64(block.timestamp));
        assertEq(next.windowEnd, uint64(block.timestamp + 5));
        assertEq(next.bondCount, 0);

        _bond(alice, true, 1 ether);
        assertEq(auction.getLoop(2).bondCount, 1);
    }

    function _openThree() internal returns (uint256 id, uint256 originMs) {
        _bond(alice, true, 1 ether);
        _bond(bob, false, 2 ether);
        _bond(carol, true, 3 ether);
        (id, originMs) = _releaseOpen();
        assertEq(originMs, 1_700_000_000_000);
    }

    function _print(uint256 latencyMs) internal {
        _bond(carol, true, 1 ether);
        (uint256 id, uint256 originMs) = _releaseOpen();
        _settleAt(id, originMs, latencyMs);
        vm.warp(auction.getLoop(id).settledAtMs / 1000 + 2);
        auction.advance();
    }

    function _releaseOpen() internal returns (uint256 id, uint256 originMs) {
        id = auction.loopCount();
        originMs = _release();
    }

    function _release() internal returns (uint256 originMs) {
        uint256 end = auction.getLoop(auction.loopCount()).windowEnd;
        uint256 stamp = end > 1_700_000_000 ? end : 1_700_000_000;
        _setClock(stamp, 0);
        auction.closeWindow();
        originMs = auction.getLoop(auction.loopCount()).originMs;
        assertEq(originMs, uint256(BaseTimeStub(BASE_TIME).timestampMs()));
    }

    function _settleAt(uint256 id, uint256 originMs, uint256 latencyMs) internal {
        uint256 at = originMs + latencyMs;
        _setClock(at / 1000, uint16(at % 1000));
        ClearanceAuction.Loop memory book = auction.getLoop(id);
        vm.prank(proxy);
        auction.settle(address(reactive), id, originMs, book.originBlock, uint256(keccak256("origin")));
    }

    function _bond(address bidder, bool up, uint256 amount) internal {
        uint256 credit = auction.withdrawable(bidder);
        uint256 fromCredit = credit < amount ? credit : amount;
        uint256 pay = amount - fromCredit;
        vm.deal(bidder, pay);
        vm.prank(bidder);
        auction.postBond{value: pay}(up, 2, amount);
    }

    function _withdraw(address bidder) internal returns (uint256 received) {
        uint256 before = bidder.balance;
        vm.prank(bidder);
        auction.withdraw();
        received = bidder.balance - before;
    }

    function _signSessionBet(
        uint256 privateKey,
        address account,
        uint256 loopId,
        bool up,
        uint8 multiplier,
        uint256 amount,
        uint256 nonce
    ) internal view returns (bytes memory signature) {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = auction.hashBetIntent(account, loopId, up, multiplier, amount, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _setClock(uint256 seconds_, uint16 part) internal {
        vm.warp(seconds_);
        BaseTimeStub(BASE_TIME).setTimestampMillisPart(part);
    }

    function _originLog(uint256 auctionId, uint256 originMs, uint256 originBlock)
        internal
        view
        returns (IReactive.LogRecord memory)
    {
        return IReactive.LogRecord({
            chainId: 84532,
            contractAddress: address(auction),
            topic0: TOPIC,
            topic1: auctionId,
            topic2: auctionId,
            topic3: 0,
            data: abi.encode(originMs),
            blockNumber: originBlock,
            opCode: 3,
            blockHash: 0,
            txHash: uint256(keccak256("origin-tx")),
            logIndex: 0
        });
    }

    function _decodeSettle(bytes memory payload)
        internal
        pure
        returns (address sender, uint256 auctionId, uint256 originMs, uint256 originBlock, uint256 originTxHash)
    {
        bytes memory args = new bytes(payload.length - 4);
        for (uint256 i = 0; i < args.length; ++i) {
            args[i] = payload[i + 4];
        }
        (sender, auctionId, originMs, originBlock, originTxHash) =
            abi.decode(args, (address, uint256, uint256, uint256, uint256));
    }
}
