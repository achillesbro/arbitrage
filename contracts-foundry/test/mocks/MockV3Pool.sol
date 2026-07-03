// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IUniswapV3SwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/**
 * @notice Minimal UniswapV3-pool mock that faithfully reproduces swap()'s deferred-payment
 *         semantics: output is sent to the recipient FIRST, then the callback is invoked, and
 *         only afterwards is the input payment verified. Constant-rate (no curve) for determinism.
 *         rateZ4O / rateO4Z are 1e18-scaled "amountOut per amountIn" for each direction.
 */
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint256 public rateZ4O; // token0 -> token1
    uint256 public rateO4Z; // token1 -> token0

    constructor(address _t0, address _t1, uint256 _rateZ4O, uint256 _rateO4Z) {
        token0 = _t0;
        token1 = _t1;
        rateZ4O = _rateZ4O;
        rateO4Z = _rateO4Z;
    }

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 /*sqrtPriceLimitX96*/,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1) {
        require(amountSpecified > 0, "exact-in only");
        uint256 amountIn = uint256(amountSpecified);

        (address tin, address tout, uint256 rate) =
            zeroForOne ? (token0, token1, rateZ4O) : (token1, token0, rateO4Z);
        uint256 amountOut = (amountIn * rate) / 1e18;

        // optimistic transfer of output BEFORE collecting input
        IERC20(tout).transfer(recipient, amountOut);

        if (zeroForOne) {
            amount0 = int256(amountIn);
            amount1 = -int256(amountOut);
        } else {
            amount1 = int256(amountIn);
            amount0 = -int256(amountOut);
        }

        uint256 balBefore = IERC20(tin).balanceOf(address(this));
        IUniswapV3SwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
        require(IERC20(tin).balanceOf(address(this)) >= balBefore + amountIn, "input not paid");
    }
}
