// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Script, console2 } from "forge-std/Script.sol";
import { ClearanceReactive } from "../src/ClearanceReactive.sol";

/// @notice Deploys the reactive contract on Lasna. Fund it with lREACT via `value`.
contract DeployReactive is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        uint256 fund = vm.envOr("REACTIVE_FUND_WEI", uint256(0.05 ether));
        vm.startBroadcast(pk);
        ClearanceReactive reactive = new ClearanceReactive{ value: fund }(vm.addr(pk), 84532);
        vm.stopBroadcast();
        console2.log("ClearanceReactive", address(reactive));
    }
}
