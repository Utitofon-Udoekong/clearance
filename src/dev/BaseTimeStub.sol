// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IBaseTime } from "../interfaces/IBaseTime.sol";

/// @notice Same read formula as the BaseTime predeploy, for Anvil and Foundry only.
/// @dev Etch the runtime at `0x4200000000000000000000000000000000000030`. Do not deploy this on Base.
contract BaseTimeStub is IBaseTime {
    uint16 public timestampMillisPart;

    function setTimestampMillisPart(uint16 part) external {
        timestampMillisPart = part;
    }

    function timestampMs() external view returns (uint64) {
        return uint64(block.timestamp * 1000 + timestampMillisPart);
    }
}
