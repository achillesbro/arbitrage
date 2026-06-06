// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../src/ArbExecutor.sol";
import "./mocks/MockERC20.sol";
import "./mocks/MockV3Pool.sol";

contract ArbExecutorTest is Test {
    ArbExecutor arb;
    MockERC20 TKA; // base
    MockERC20 TKB;
    MockERC20 TKC;

    address owner = address(this);
    address stranger = address(0xBEEF);

    uint256 constant ONE = 1e18;
    uint256 constant FUND = 1e24;

    function setUp() public {
        arb = new ArbExecutor(owner);
        TKA = new MockERC20("TokenA", "TKA", 18);
        TKB = new MockERC20("TokenB", "TKB", 18);
        TKC = new MockERC20("TokenC", "TKC", 18);
    }

    // ---- helpers ----

    function _twoLegPools(uint256 rO4Z) internal returns (MockV3Pool poolAB, MockV3Pool poolBA) {
        // poolAB: TKA->TKB at 2.0 ; poolBA: TKB->TKA at rO4Z
        poolAB = new MockV3Pool(address(TKA), address(TKB), 2 * ONE, 0);
        poolBA = new MockV3Pool(address(TKA), address(TKB), 0, rO4Z);
        TKB.mint(address(poolAB), FUND); // poolAB sends TKB out
        TKA.mint(address(poolBA), FUND); // poolBA sends TKA out
    }

    function _twoLegRoute(MockV3Pool poolAB, MockV3Pool poolBA) internal pure returns (ArbExecutor.Leg[] memory legs) {
        legs = new ArbExecutor.Leg[](2);
        legs[0] = ArbExecutor.Leg(address(poolAB), true, 0);  // TKA->TKB
        legs[1] = ArbExecutor.Leg(address(poolBA), false, 0); // TKB->TKA
    }

    // ============================================================ PROFIT PATHS

    function test_Inventory_Profit() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17); // product 2*0.6=1.2
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);

        TKA.mint(address(arb), 10 * ONE);
        int256 profit = arb.executeArbInventory(legs, address(TKA), ONE, ONE / 10, 0);

        assertEq(profit, int256(2 * ONE / 10), "profit 0.2 TKA");
        assertEq(TKA.balanceOf(address(arb)), 102 * ONE / 10, "base 10.2");
        assertEq(TKB.balanceOf(address(arb)), 0, "no TKB dust");
    }

    function test_Flash_Profit_NoCapital() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17);
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);

        // executor holds ZERO base
        assertEq(TKA.balanceOf(address(arb)), 0);
        int256 profit = arb.executeArbFlash(legs, address(TKA), ONE, ONE / 10, 0);

        assertEq(profit, int256(2 * ONE / 10), "flash profit 0.2 TKA");
        assertEq(TKA.balanceOf(address(arb)), 2 * ONE / 10, "kept 0.2");
        assertEq(TKB.balanceOf(address(arb)), 0, "no TKB dust");
    }

    function test_ThreeLeg_Flash() public {
        // TKA->TKB (2.0) ; TKB->TKC (2.0) ; TKC->TKA (0.3) => product 1.2
        MockV3Pool p1 = new MockV3Pool(address(TKA), address(TKB), 2 * ONE, 0);
        MockV3Pool p2 = new MockV3Pool(address(TKB), address(TKC), 2 * ONE, 0);
        MockV3Pool p3 = new MockV3Pool(address(TKA), address(TKC), 0, 3e17);
        TKB.mint(address(p1), FUND);
        TKC.mint(address(p2), FUND);
        TKA.mint(address(p3), FUND);

        ArbExecutor.Leg[] memory legs = new ArbExecutor.Leg[](3);
        legs[0] = ArbExecutor.Leg(address(p1), true, 0);  // TKA->TKB
        legs[1] = ArbExecutor.Leg(address(p2), true, 0);  // TKB->TKC
        legs[2] = ArbExecutor.Leg(address(p3), false, 0); // TKC->TKA

        int256 profit = arb.executeArbFlash(legs, address(TKA), ONE, ONE / 10, 0);
        assertEq(profit, int256(2 * ONE / 10), "3-leg profit 0.2");
        assertEq(TKB.balanceOf(address(arb)), 0);
        assertEq(TKC.balanceOf(address(arb)), 0);
    }

    // ============================================================ REVERTS / GUARDS

    function test_Revert_Unprofitable() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(4e17); // product 2*0.4=0.8 < 1
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);
        TKA.mint(address(arb), 10 * ONE);

        vm.expectRevert(); // Unprofitable
        arb.executeArbInventory(legs, address(TKA), ONE, 0, 0);
    }

    function test_Revert_NotExecutor() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17);
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);

        vm.prank(stranger);
        vm.expectRevert(ArbExecutor.NotExecutor.selector);
        arb.executeArbFlash(legs, address(TKA), ONE, 0, 0);
    }

    function test_Revert_Paused() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17);
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);
        arb.setPaused(true);

        vm.expectRevert(ArbExecutor.IsPaused.selector);
        arb.executeArbFlash(legs, address(TKA), ONE, 0, 0);
    }

    function test_Revert_Expired() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17);
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);
        vm.warp(1000);

        vm.expectRevert(ArbExecutor.Expired.selector);
        arb.executeArbFlash(legs, address(TKA), ONE, 0, 999);
    }

    function test_Revert_BadLegs() public {
        ArbExecutor.Leg[] memory one = new ArbExecutor.Leg[](1);
        one[0] = ArbExecutor.Leg(address(0), true, 0);
        vm.expectRevert(ArbExecutor.BadLegs.selector);
        arb.executeArbInventory(one, address(TKA), ONE, 0, 0);
    }

    function test_Revert_InsufficientInventory() public {
        (MockV3Pool poolAB, MockV3Pool poolBA) = _twoLegPools(6e17);
        ArbExecutor.Leg[] memory legs = _twoLegRoute(poolAB, poolBA);
        // no TKA funded
        vm.expectRevert(ArbExecutor.InsufficientInventory.selector);
        arb.executeArbInventory(legs, address(TKA), ONE, 0, 0);
    }

    function test_Revert_CallbackSpoof() public {
        // Calling the callback out of band (no active swap => _expectedPool==0) must revert.
        vm.expectRevert(ArbExecutor.BadCallback.selector);
        arb.uniswapV3SwapCallback(int256(ONE), -int256(ONE), "");
    }

    // ============================================================ ADMIN

    function test_SetExecutor_OnlyOwner() public {
        vm.prank(stranger);
        vm.expectRevert();
        arb.setExecutor(stranger, true);

        arb.setExecutor(stranger, true);
        assertTrue(arb.executors(stranger));
    }

    function test_Withdraw() public {
        TKA.mint(address(arb), 5 * ONE);
        arb.withdraw(address(TKA), owner, 0); // full balance
        assertEq(TKA.balanceOf(address(arb)), 0);
        assertEq(TKA.balanceOf(owner), 5 * ONE);
    }
}
