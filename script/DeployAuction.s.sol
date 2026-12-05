// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Script, console2 } from "forge-std/Script.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { ClearanceAuction } from "../src/ClearanceAuction.sol";

/// @notice Deploys the auction on Base Sepolia. `value` is the callback reserve, not bond escrow.
contract DeployAuction is Script {
    /// @dev Base Sepolia callback proxy, confirmed in the Reactive origins table and by code size.
    address internal constant CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;

    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address reactive = vm.envAddress("REACTIVE_ADDRESS");
        uint256 fund = vm.envOr("AUCTION_RESERVE_WEI", uint256(0.02 ether));
        vm.startBroadcast(pk);
        ClearanceAuction auction =
            new ClearanceAuction{ value: fund }(IPayable(payable(CALLBACK_PROXY)), reactive, vm.addr(pk));
        vm.stopBroadcast();
        console2.log("ClearanceAuction", address(auction));
        console2.log("BondVault", address(auction.vault()));
    }
}
