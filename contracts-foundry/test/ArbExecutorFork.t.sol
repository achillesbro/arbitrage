// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../src/ArbExecutor.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @dev Minimal helper to perturb a real pool's price with a single direct swap (pays in the callback).
contract Poker {
    uint160 constant MIN = 4295128739;
    uint160 constant MAX = 1461446703485210103287273052203988822378723970342;

    function poke(address pool, bool zeroForOne, uint256 amountIn) external {
        IUniswapV3PoolMinimal(pool).swap(
            address(this),
            zeroForOne,
            int256(amountIn),
            zeroForOne ? MIN + 1 : MAX - 1,
            ""
        );
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata) external { _pay(a0, a1); }
    function hyperswapV3SwapCallback(int256 a0, int256 a1, bytes calldata) external { _pay(a0, a1); }

    function _pay(int256 a0, int256 a1) internal {
        address pool = msg.sender;
        if (a0 > 0) IERC20(IUniswapV3PoolMinimal(pool).token0()).transfer(pool, uint256(a0));
        else if (a1 > 0) IERC20(IUniswapV3PoolMinimal(pool).token1()).transfer(pool, uint256(a1));
    }
}

/**
 * @notice Live-fork validation of ArbExecutor against REAL HyperEVM UniV3-style pools.
 *
 * Strategy: run a fee-losing round-trip (token0 -> token1 -> token0) through ONE real pool.
 * It must reach the profit check and revert with `Unprofitable`. If the callback selector or
 * swap interface were wrong, the pool's callback into our contract would fail and the call would
 * revert with a DIFFERENT (low-level) error -> the test would FAIL. So a PASS proves that, for
 * that DEX, our swap() call + callback selector + amount chaining all work end-to-end on chain.
 *
 * Run with the fork RPC set, e.g.:
 *   RPC=https://hyperliquid-mainnet.g.alchemy.com/v2/<KEY> forge test --match-contract ArbExecutorForkTest -vv
 * Without RPC set, all tests skip.
 */
contract ArbExecutorForkTest is Test {
    ArbExecutor arb;
    bool skipAll;

    // Real pools — factories + callback selectors verified on-chain.
    address constant HYPERSWAP_V3  = 0x337b56d87A6185cD46AF3Ac2cDF03CBC37070C30; // cb 0xfa85398b
    address constant HYBRA_CL_V3   = 0x3603ffEbB994CC110b4186040CaC3005B2cf4465; // cb 0xfa461e33
    address constant HYBRA_CL_V4   = 0x7FB49675FE9b32EF36b27895c7A1257f58a17E35; // proxy -> cb 0xfa461e33
    address constant PROJECT_X     = 0x6c9A33E3b592C0d65B3Ba59355d5Be0d38259285; // cb 0xfa461e33
    address constant ULTRASOLID_V3 = 0xc8C4bE1DC9B90fAbF408fbe8ECc5554b980a07f8; // cb 0xfa461e33

    function setUp() public {
        string memory rpc = vm.envOr("RPC", string(""));
        if (bytes(rpc).length == 0) {
            skipAll = true;
            return;
        }
        // Fork at latest: Alchemy's free tier doesn't serve archive state at pinned old blocks.
        vm.createSelectFork(rpc);
        arb = new ArbExecutor(address(this));
    }

    function _assertInterface(address pool, string memory label) internal {
        if (skipAll) {
            vm.skip(true);
            return;
        }
        address t0 = IUniswapV3PoolMinimal(pool).token0();
        uint8 dec = IERC20Metadata(t0).decimals();
        uint256 amountIn = 10 ** dec / 100; // 0.01 token0 (small => low impact)
        if (amountIn == 0) amountIn = 1;
        deal(t0, address(arb), amountIn);

        ArbExecutor.Leg[] memory legs = new ArbExecutor.Leg[](2);
        legs[0] = ArbExecutor.Leg(pool, true, 0); // token0 -> token1
        legs[1] = ArbExecutor.Leg(pool, false, 0); // token1 -> token0

        // Round-trip loses only fees => must revert with Unprofitable (not a callback/interface error).
        // expectPartialRevert matches the selector regardless of the error's args.
        vm.expectPartialRevert(ArbExecutor.Unprofitable.selector);
        arb.executeArbInventory(legs, t0, amountIn, 0, 0);
        emit log_string(string.concat(unicode"   interface OK: ", label));
    }

    /// @notice Manufacture a real cross-pool spread (perturb the shallow pool), then prove the
    ///         contract captures a POSITIVE profit on real HyperEVM pools.
    function test_Fork_ProfitCapture() public {
        if (skipAll) {
            vm.skip(true);
            return;
        }
        address WHYPE = 0x5555555555555555555555555555555555555555;
        address poolDeep = HYPERSWAP_V3;    // reference (deep)
        address poolShallow = ULTRASOLID_V3; // perturbed (shallow)

        // 1) Perturb: dump WHYPE -> USD₮0 into the shallow pool, dropping its WHYPE price.
        Poker poker = new Poker();
        deal(WHYPE, address(poker), 300e18);
        poker.poke(poolShallow, true, 300e18); // zeroForOne: WHYPE(token0) -> USD₮0

        // 2) Arb: WHYPE -[deep, sell high]-> USD₮0 -[shallow, buy cheap]-> WHYPE
        uint256 amountIn = 2e18;
        deal(WHYPE, address(arb), amountIn);

        ArbExecutor.Leg[] memory legs = new ArbExecutor.Leg[](2);
        legs[0] = ArbExecutor.Leg(poolDeep, true, 0);     // WHYPE -> USD₮0
        legs[1] = ArbExecutor.Leg(poolShallow, false, 0); // USD₮0 -> WHYPE

        uint256 balBefore = IERC20(WHYPE).balanceOf(address(arb));
        int256 profit = arb.executeArbInventory(legs, WHYPE, amountIn, 1, 0); // minProfit = 1 wei => must be profitable
        uint256 balAfter = IERC20(WHYPE).balanceOf(address(arb));

        assertGt(profit, 0, "expected positive WHYPE profit");
        assertEq(int256(balAfter) - int256(balBefore), profit, "profit matches balance delta");
        emit log_named_decimal_int("   captured WHYPE profit", profit, 18);
    }

    function test_Fork_HyperSwapV3() public { _assertInterface(HYPERSWAP_V3, "HyperSwap V3 (0xfa85398b)"); }
    function test_Fork_HybraCLv3() public { _assertInterface(HYBRA_CL_V3, "Hybra CL v3"); }
    function test_Fork_HybraCLv4() public { _assertInterface(HYBRA_CL_V4, "Hybra CL v4 (proxy)"); }
    function test_Fork_ProjectX() public { _assertInterface(PROJECT_X, "Project X"); }
    function test_Fork_UltraSolidV3() public { _assertInterface(ULTRASOLID_V3, "UltraSolid V3"); }
}
