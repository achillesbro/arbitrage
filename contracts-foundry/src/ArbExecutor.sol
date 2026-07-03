// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title  ArbExecutor (v1)
 * @notice N-leg, cross-pool, atomic circular-arbitrage executor for UniswapV3-style pools.
 *
 * Design (see audit + recon of the live HyperEVM arber):
 *  - Talks to POOLS DIRECTLY (no routers) => no ERC20 approvals are ever needed, so there
 *    is no approval-drain surface. Each pool pulls payment via uniswapV3SwapCallback.
 *  - Two funding modes share one swap engine:
 *      * INVENTORY: the contract spends its own base-token balance for leg 0.
 *      * FLASH:     leg 0 uses V3 swap()'s DEFERRED payment. The pool sends the output
 *                   first and only collects the input inside the callback; we run the rest
 *                   of the cycle there, then repay leg 0. (This is swap()'s callback, NOT
 *                   the separate pool.flash() function — no extra flash premium, just the
 *                   normal swap fee, which leg 0 incurs anyway.)
 *  - Amounts are CHAINED from the real on-chain output of each leg (swap return value),
 *    never pre-encoded off-chain => no stranded dust, no size-mismatch reverts.
 *  - Profit is enforced in the base token: baseAfter >= baseBefore + minProfit, else revert.
 *    The off-chain brain sets minProfit >= gas-equivalent. There is NO allowLoss mode.
 *
 * Security:
 *  - executor-only (whitelist ON by default; owner is the first executor).
 *  - the swap callback is gated by an expected-pool guard that is set immediately before each
 *    swap and CLEARED at the top of the callback, so a pool can be called back exactly once and
 *    no foreign contract can invoke the callback out of band.
 *  - the atomic profit floor is the ultimate backstop: any mid-cycle value leak makes the whole
 *    transaction revert. Routes are executor-curated; do not route through untrusted pools.
 *  - the contract is safe to leave funded (inventory mode), but holds no standing approvals.
 */
contract ArbExecutor is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // Uniswap V3 TickMath bounds (sqrtPriceLimit sentinels when caller passes 0).
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
    uint256 internal constant MAX_LEGS = 8;

    struct Leg {
        address pool;              // UniswapV3-style pool
        bool zeroForOne;           // true: swap token0 -> token1
        uint160 sqrtPriceLimitX96; // 0 => use min/max bound for the direction
    }

    mapping(address => bool) public executors;
    bool public paused;

    // --- transient execution guards (cleared within each call) ---
    address private _expectedPool;  // only this pool may invoke the callback right now
    bool private _payImmediately;    // true: callback pays from holdings; false: leg-0 flash orchestration

    event ArbExecuted(address indexed executor, address indexed base, uint256 amountIn, int256 profit, bool flash);
    event ExecutorSet(address indexed who, bool allowed);
    event PausedSet(bool paused);
    event Withdraw(address indexed token, address indexed to, uint256 amount);

    error NotExecutor();
    error IsPaused();
    error Expired();
    error BadLegs();
    error AmountTooLarge();
    error InsufficientInventory();
    error Unprofitable(uint256 baseBefore, uint256 baseAfter, uint256 required);
    error BadCallback();

    modifier onlyExecutor() {
        if (!executors[msg.sender]) revert NotExecutor();
        _;
    }
    modifier notPaused() {
        if (paused) revert IsPaused();
        _;
    }
    modifier notExpired(uint256 deadline) {
        if (deadline != 0 && block.timestamp > deadline) revert Expired();
        _;
    }

    constructor(address _owner) Ownable(_owner) {
        executors[_owner] = true;
        emit ExecutorSet(_owner, true);
    }

    // ============================================================ ADMIN

    function setExecutor(address who, bool allowed) external onlyOwner {
        executors[who] = allowed;
        emit ExecutorSet(who, allowed);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice Withdraw ERC20 (amount 0 => full balance). Contract holds no standing approvals.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (amount == 0) amount = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(to, amount);
        emit Withdraw(token, to, amount);
    }

    function withdrawNative(address payable to) external onlyOwner {
        (bool ok, ) = to.call{value: address(this).balance}("");
        require(ok, "native xfer failed");
    }

    // ============================================================ ENTRYPOINTS

    /**
     * @notice Execute an N-leg circular arb funded by the contract's own base balance.
     * @dev legs must form a closed cycle: leg[0].in == base and leg[last].out == base.
     */
    function executeArbInventory(
        Leg[] calldata legs,
        address base,
        uint256 amountIn,
        uint256 minProfit,
        uint256 deadline
    ) external onlyExecutor notPaused notExpired(deadline) nonReentrant returns (int256 profit) {
        _checkLegs(legs);
        uint256 baseBefore = IERC20(base).balanceOf(address(this));
        if (baseBefore < amountIn) revert InsufficientInventory();

        _payImmediately = true;
        uint256 amt = amountIn;
        for (uint256 i = 0; i < legs.length; ++i) {
            amt = _swapExact(legs[i].pool, legs[i].zeroForOne, legs[i].sqrtPriceLimitX96, amt);
        }
        _payImmediately = false;

        profit = _settle(base, baseBefore, minProfit);
        emit ArbExecuted(msg.sender, base, amountIn, profit, false);
    }

    /**
     * @notice Execute an N-leg circular arb funded by leg-0's swap() deferred payment (no capital needed).
     * @dev leg[0] borrows by receiving its output first; the callback runs legs[1..] then repays leg[0].
     */
    function executeArbFlash(
        Leg[] calldata legs,
        address base,
        uint256 amountIn,
        uint256 minProfit,
        uint256 deadline
    ) external onlyExecutor notPaused notExpired(deadline) nonReentrant returns (int256 profit) {
        _checkLegs(legs);
        uint256 baseBefore = IERC20(base).balanceOf(address(this));

        Leg calldata l0 = legs[0];
        _payImmediately = false; // leg-0 callback orchestrates the rest, then repays
        _expectedPool = l0.pool;
        IUniswapV3PoolMinimal(l0.pool).swap(
            address(this),
            l0.zeroForOne,
            _toInt(amountIn),
            _limit(l0.zeroForOne, l0.sqrtPriceLimitX96),
            abi.encode(legs, base)
        );
        _expectedPool = address(0);

        profit = _settle(base, baseBefore, minProfit);
        emit ArbExecuted(msg.sender, base, amountIn, profit, true);
    }

    // ============================================================ SWAP CALLBACK

    // Callback selectors verified on-chain (HyperEVM) from real pool/impl bytecode:
    //   0xfa461e33 uniswapV3SwapCallback   -> Hybra CL v3, Hybra CL v4 (impl), Project X, UltraSolid V3
    //   0xfa85398b hyperswapV3SwapCallback -> HyperSwap V3 (renamed fork)
    // Both route to the same handler. Add a new alias here only after confirming a DEX's
    // selector from its pool bytecode (never assume).
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _handleCallback(amount0Delta, amount1Delta, data);
    }

    function hyperswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _handleCallback(amount0Delta, amount1Delta, data);
    }

    function _handleCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) internal {
        // Only the pool we are mid-swap with may call back, and only once (cleared here).
        if (_expectedPool == address(0) || msg.sender != _expectedPool) revert BadCallback();
        _expectedPool = address(0);

        if (_payImmediately) {
            // We already hold the input token; pay the positive delta to the pool.
            _pay(msg.sender, amount0Delta, amount1Delta);
            return;
        }

        // Flash leg-0: output already received; run the remaining legs, then repay leg-0.
        (Leg[] memory legs, address base) = abi.decode(data, (Leg[], address));
        bool z0 = legs[0].zeroForOne;
        uint256 received = uint256(-(z0 ? amount1Delta : amount0Delta)); // leg-0 output we hold
        uint256 owed = uint256(z0 ? amount0Delta : amount1Delta);         // base we must repay leg-0

        _payImmediately = true;
        uint256 amt = received;
        for (uint256 i = 1; i < legs.length; ++i) {
            amt = _swapExact(legs[i].pool, legs[i].zeroForOne, legs[i].sqrtPriceLimitX96, amt);
        }
        _payImmediately = false;

        IERC20(base).safeTransfer(msg.sender, owed); // repay leg-0
    }

    // ============================================================ INTERNAL

    function _swapExact(address pool, bool zeroForOne, uint160 sqrtLimit, uint256 amountIn)
        internal
        returns (uint256 amountOut)
    {
        _expectedPool = pool;
        (int256 a0, int256 a1) = IUniswapV3PoolMinimal(pool).swap(
            address(this),
            zeroForOne,
            _toInt(amountIn),
            _limit(zeroForOne, sqrtLimit),
            ""
        );
        amountOut = uint256(-(zeroForOne ? a1 : a0));
    }

    function _pay(address pool, int256 amount0Delta, int256 amount1Delta) internal {
        if (amount0Delta > 0) {
            IERC20(IUniswapV3PoolMinimal(pool).token0()).safeTransfer(pool, uint256(amount0Delta));
        } else if (amount1Delta > 0) {
            IERC20(IUniswapV3PoolMinimal(pool).token1()).safeTransfer(pool, uint256(amount1Delta));
        }
    }

    function _settle(address base, uint256 baseBefore, uint256 minProfit) internal view returns (int256 profit) {
        uint256 baseAfter = IERC20(base).balanceOf(address(this));
        uint256 required = baseBefore + minProfit;
        if (baseAfter < required) revert Unprofitable(baseBefore, baseAfter, required);
        profit = int256(baseAfter) - int256(baseBefore);
    }

    function _checkLegs(Leg[] calldata legs) internal pure {
        if (legs.length < 2 || legs.length > MAX_LEGS) revert BadLegs();
    }

    function _limit(bool zeroForOne, uint160 sqrtLimit) internal pure returns (uint160) {
        if (sqrtLimit != 0) return sqrtLimit;
        return zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1;
    }

    function _toInt(uint256 x) internal pure returns (int256) {
        if (x > uint256(type(int256).max)) revert AmountTooLarge();
        return int256(x);
    }

    receive() external payable {}
}

interface IUniswapV3PoolMinimal {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);

    function token0() external view returns (address);
    function token1() external view returns (address);
}
