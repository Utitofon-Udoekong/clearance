// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/// @notice Records `subscribe` and `requestCallbackV_1_0`. Etched at the system address in tests.
contract SystemStub is ISystemContract {
    uint256 public subscriptions;
    uint256 public calls;
    uint256 public chainId;
    address public recipient;
    uint64 public gasLimit;
    bytes public payload;

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external {
        subscriptions += 1;
    }

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function requestCallback(CallbackVersion, bytes memory) external {}

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external {
        calls += 1;
        chainId = config_.chainId;
        recipient = config_.recipient;
        gasLimit = config_.gasLimit;
        payload = config_.payload;
    }

    function debt(address) external pure returns (uint256) {
        return 0;
    }

    receive() external payable {}
}
