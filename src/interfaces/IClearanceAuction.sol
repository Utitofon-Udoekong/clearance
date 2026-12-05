// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @notice Settlement entry the reactive contract requests. The first argument is the injected sender.
interface IClearanceAuction {
    function settle(
        address reactiveSender,
        uint256 auctionId,
        uint256 originMs,
        uint256 originBlock,
        uint256 originTxHash
    ) external;
}
