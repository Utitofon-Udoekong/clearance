// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @notice Base Denim predeploy. `timestampMs` is `block.timestamp * 1000 + timestampMillisPart`.
/// @dev Proxy `0x4200000000000000000000000000000000000030`. The millisecond part is 0, 200, 400, 600, or 800.
interface IBaseTime {
    function timestampMillisPart() external view returns (uint16);

    function timestampMs() external view returns (uint64);
}
