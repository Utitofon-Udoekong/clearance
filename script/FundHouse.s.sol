// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console2} from "forge-std/Script.sol";
import {ClearanceAuction} from "../src/ClearanceAuction.sol";

contract FundHouse is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address auctionAddress = vm.envAddress("AUCTION_ADDRESS");
        uint256 amount = vm.envUint("HOUSE_FUND_WEI");

        vm.startBroadcast(pk);
        ClearanceAuction(payable(auctionAddress)).fundHouse{value: amount}();
        vm.stopBroadcast();
        console2.log("Funded house", auctionAddress, amount);
    }
}
