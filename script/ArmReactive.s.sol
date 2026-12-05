// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Script, console2 } from "forge-std/Script.sol";
import { ClearanceReactive } from "../src/ClearanceReactive.sol";

/// @notice One subscription: Base Sepolia `AnswerUpdated` from the auction.
contract ArmReactive is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        ClearanceReactive reactive = ClearanceReactive(payable(vm.envAddress("REACTIVE_ADDRESS")));
        address auction = vm.envAddress("AUCTION_ADDRESS");
        vm.startBroadcast(pk);
        reactive.setAuction(auction);
        vm.stopBroadcast();
        console2.log("Armed", auction);
    }
}
