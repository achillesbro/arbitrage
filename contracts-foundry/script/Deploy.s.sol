// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "../src/SimpleArbitrage.sol";

contract DeploySimpleArbitrage is Script {
    // Known routers on HyperEVM (all 11)
    address constant HYPERSWAP_V3 = 0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D;
    address constant HYPERSWAP_V2 = 0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A;
    address constant KITTENSWAP = 0x4e73E421480a7E0C24fB3c11019254edE194f736;
    address constant HYBRA_CL_V3 = 0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801;
    address constant HYBRA_CL_V4 = 0xbEc2Bf10B7172C8E5621569bD285E9adB1806426;
    address constant HYBRA_SOLIDLY = 0x0d76Fcf33C6EDeD05696549757d136788C98CC9D;
    address constant ULTRASOLID_V3 = 0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6;
    address constant ULTRASOLID_V2 = 0xaF9C7c48e8489F640c6694037bA24846a1fEC60e;
    address constant RAMSES_V3 = 0x76D91074B46fF76E04FE59a90526a40009943fd2;
    address constant RAMSES_V2 = 0xdcC44285fBc236457A5cd91C2f77AD8421B0D8ED;
    address constant PRJX_V3 = 0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B;
    address constant NEST_EXCHANGE = 0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9;
    
    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);
        
        console.log("Deploying SimpleArbitrage v2...");
        console.log("Deployer:", deployer);
        
        vm.startBroadcast(deployerPrivateKey);
        
        // Deploy contract with deployer as owner
        SimpleArbitrage arb = new SimpleArbitrage(deployer);
        
        console.log("Contract deployed at:", address(arb));
        
        // Whitelist all known routers (12 total)
        address[] memory routers = new address[](12);
        routers[0] = HYPERSWAP_V3;
        routers[1] = HYPERSWAP_V2;
        routers[2] = KITTENSWAP;
        routers[3] = HYBRA_CL_V3;
        routers[4] = HYBRA_CL_V4;
        routers[5] = HYBRA_SOLIDLY;
        routers[6] = ULTRASOLID_V3;
        routers[7] = ULTRASOLID_V2;
        routers[8] = RAMSES_V3;
        routers[9] = RAMSES_V2;
        routers[10] = PRJX_V3;
        routers[11] = NEST_EXCHANGE;
        
        arb.setRoutersAllowed(routers);
        console.log("Whitelisted", routers.length, "routers");
        
        vm.stopBroadcast();
        
        // Verification
        console.log("\n=== DEPLOYMENT COMPLETE ===");
        console.log("Contract:", address(arb));
        console.log("Owner:", arb.owner());
        console.log("Paused:", arb.paused());
        console.log("\nWhitelisted Routers (11):");
        console.log("  HyperSwap V3:", arb.isRouterAllowed(HYPERSWAP_V3));
        console.log("  HyperSwap V2:", arb.isRouterAllowed(HYPERSWAP_V2));
        console.log("  Kittenswap:", arb.isRouterAllowed(KITTENSWAP));
        console.log("  Hybra CL V3:", arb.isRouterAllowed(HYBRA_CL_V3));
        console.log("  Hybra CL V4:", arb.isRouterAllowed(HYBRA_CL_V4));
        console.log("  Hybra Solidly:", arb.isRouterAllowed(HYBRA_SOLIDLY));
        console.log("  UltraSolid V3:", arb.isRouterAllowed(ULTRASOLID_V3));
        console.log("  UltraSolid V2:", arb.isRouterAllowed(ULTRASOLID_V2));
        console.log("  Ramses V3:", arb.isRouterAllowed(RAMSES_V3));
        console.log("  Ramses V2:", arb.isRouterAllowed(RAMSES_V2));
        console.log("  Project X V3:", arb.isRouterAllowed(PRJX_V3));
        console.log("  Nest Exchange:", arb.isRouterAllowed(NEST_EXCHANGE));
        console.log("\n=== v2 FEATURES ===");
        console.log("- allowLoss: Allow unprofitable trades for testing");
        console.log("- deadline: MEV protection with tx expiry");
        console.log("- paused: Emergency stop mechanism");
        console.log("- getRouterAllowance: Check token approvals");
        console.log("\n=== NEXT STEPS ===");
        console.log("1. Approve tokens: arb.batchApprove([tokens], [routers])");
        console.log("2. Fund contract with tokens");
        console.log("3. Test with executeArbitrage(..., allowLoss=true, deadline=0, ...)");
        console.log("\n=== EMERGENCY ===");
        console.log("Pause: arb.setPaused(true)");
        console.log("Withdraw: arb.emergencyWithdraw(tokenAddress)");
    }
}

