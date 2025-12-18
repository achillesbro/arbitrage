// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * ╔══════════════════════════════════════════════════════════════════════════════╗
 * ║                         SIMPLE ARBITRAGE CONTRACT v2                         ║
 * ╠══════════════════════════════════════════════════════════════════════════════╣
 * ║  Purpose: Execute atomic two-leg arbitrage between DEX pools                  ║
 * ║  Supports: UniV2, UniV3, Solidly, Algebra routers                            ║
 * ║  Chain: HyperEVM (Chain ID: 999)                                             ║
 * ╠══════════════════════════════════════════════════════════════════════════════╣
 * ║  v2 CHANGES:                                                                  ║
 * ║  - Added `allowLoss` parameter for testing unprofitable trades               ║
 * ║  - Added `paused` state with emergency stop                                  ║
 * ║  - Added `deadline` parameter for MEV protection                             ║
 * ║  - Added `getRouterAllowance` view function                                  ║
 * ║  - Improved profit calculation to handle losses gracefully                   ║
 * ╠══════════════════════════════════════════════════════════════════════════════╣
 * ║  FLOW:                                                                        ║
 * ║  1. Caller transfers tokens to contract (or uses pre-funded balance)         ║
 * ║  2. Contract executes Swap A (tokenIn → tokenMid)                            ║
 * ║  3. Contract executes Swap B (tokenMid → tokenOut)                           ║
 * ║  4. Contract verifies profit >= minProfit (unless allowLoss=true)            ║
 * ║  5. Contract returns all tokens to caller                                     ║
 * ║  6. If ANY step fails, entire transaction REVERTS (atomic guarantee)         ║
 * ╠══════════════════════════════════════════════════════════════════════════════╣
 * ║  FUTURE: Flash loan support via Hyperlend (IFlashLoanSimpleReceiver)         ║
 * ╚══════════════════════════════════════════════════════════════════════════════╝
 */

contract SimpleArbitrage is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ═══════════════════════════════════════════════════════════════════════════
    // CONSTANTS
    // ═══════════════════════════════════════════════════════════════════════════
    
    /// @notice Maximum uint256 for infinite approvals
    uint256 private constant MAX_UINT256 = type(uint256).max;

    // ═══════════════════════════════════════════════════════════════════════════
    // STATE VARIABLES
    // ═══════════════════════════════════════════════════════════════════════════
    
    /// @notice Whitelist of allowed router addresses (security: prevents malicious calls)
    mapping(address => bool) public allowedRouters;
    
    /// @notice Whitelist of addresses allowed to execute arbitrage (optional access control)
    mapping(address => bool) public allowedExecutors;
    
    /// @notice If true, only allowedExecutors can call execute functions
    bool public executorWhitelistEnabled;
    
    /// @notice If true, all execute functions are disabled (emergency stop)
    bool public paused;

    /// @notice Total successful arbitrages executed
    uint256 public totalArbitrages;
    
    /// @notice Total profit earned (in wei, across all tokens - for stats only)
    uint256 public totalProfitWei;

    // ═══════════════════════════════════════════════════════════════════════════
    // EVENTS
    // ═══════════════════════════════════════════════════════════════════════════
    
    /// @notice Emitted when an arbitrage is successfully executed
    event ArbitrageExecuted(
        address indexed executor,
        address indexed profitToken,
        int256 profit,  // Can be negative if allowLoss=true
        uint256 gasUsed
    );
    
    /// @notice Emitted when tokens are withdrawn by owner
    event EmergencyWithdraw(
        address indexed token, 
        uint256 amount
    );
    
    /// @notice Emitted when a router is added/removed from whitelist
    event RouterWhitelistUpdated(
        address indexed router, 
        bool allowed
    );
    
    /// @notice Emitted when an executor is added/removed from whitelist
    event ExecutorWhitelistUpdated(
        address indexed executor, 
        bool allowed
    );
    
    /// @notice Emitted when pause status changes
    event PauseStatusChanged(bool paused);

    // ═══════════════════════════════════════════════════════════════════════════
    // ERRORS (Gas-efficient custom errors)
    // ═══════════════════════════════════════════════════════════════════════════
    
    /// @notice Thrown when profit requirement is not met
    error UnprofitableTrade(
        uint256 balanceBefore, 
        uint256 balanceAfter, 
        uint256 minProfit
    );
    
    /// @notice Thrown when a swap call fails
    error SwapFailed(uint8 swapIndex, bytes returnData);
    
    /// @notice Thrown when router is not whitelisted
    error RouterNotAllowed(address router);
    
    /// @notice Thrown when executor is not whitelisted
    error ExecutorNotAllowed(address executor);
    
    /// @notice Thrown when zero address is provided
    error ZeroAddress();
    
    /// @notice Thrown when array lengths don't match
    error ArrayLengthMismatch();
    
    /// @notice Thrown when contract is paused
    error ContractPaused();
    
    /// @notice Thrown when deadline has passed
    error DeadlineExpired(uint256 deadline, uint256 currentTime);
    
    /// @notice Thrown when loss exceeds maximum allowed
    error ExcessiveLoss(uint256 balanceBefore, uint256 balanceAfter, uint256 maxLoss);

    // ═══════════════════════════════════════════════════════════════════════════
    // MODIFIERS
    // ═══════════════════════════════════════════════════════════════════════════
    
    /// @notice Ensures caller is allowed to execute (if whitelist is enabled)
    modifier onlyAllowedExecutor() {
        if (executorWhitelistEnabled && !allowedExecutors[msg.sender]) {
            revert ExecutorNotAllowed(msg.sender);
        }
        _;
    }
    
    /// @notice Ensures contract is not paused
    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }
    
    /// @notice Ensures deadline has not passed (0 = no deadline)
    modifier checkDeadline(uint256 deadline) {
        if (deadline != 0 && block.timestamp > deadline) {
            revert DeadlineExpired(deadline, block.timestamp);
        }
        _;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Deploy the arbitrage contract
     * @param _owner Address that will own the contract (can withdraw, manage whitelist)
     * 
     * @dev After deployment, you must:
     *      1. Call setRoutersAllowed() to whitelist DEX routers
     *      2. Call batchApprove() to approve tokens for routers
     *      3. Optionally enable executor whitelist with setExecutorWhitelistEnabled()
     */
    constructor(address _owner) Ownable(_owner) {
        // Owner is automatically an allowed executor
        allowedExecutors[_owner] = true;
        
        // Executor whitelist disabled by default (anyone can execute)
        executorWhitelistEnabled = false;
        
        // Contract starts unpaused
        paused = false;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN FUNCTIONS - Pause Control
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Emergency pause/unpause the contract
     * @param _paused True to pause, false to unpause
     * 
     * @dev When paused, all execute functions will revert.
     *      Owner can still withdraw funds and manage settings.
     */
    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PauseStatusChanged(_paused);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN FUNCTIONS - Router Management
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Add or remove a single router from whitelist
     * @param router Router address to update
     * @param allowed True to allow, false to disallow
     * 
     * @dev SECURITY: Only whitelisted routers can be called during arbitrage.
     *      This prevents malicious calldata from draining contract funds.
     */
    function setRouterAllowed(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        allowedRouters[router] = allowed;
        emit RouterWhitelistUpdated(router, allowed);
    }

    /**
     * @notice Batch add multiple routers to whitelist
     * @param routers Array of router addresses to whitelist
     * 
     * @dev Use this after deployment to whitelist all known DEX routers:
     *      - HyperSwap V3: 0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D
     *      - Kittenswap:   0x4e73E421480a7E0C24fB3c11019254edE194f736
     *      - Hybra CL V3:  0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801
     *      - etc.
     */
    function setRoutersAllowed(address[] calldata routers) external onlyOwner {
        for (uint256 i = 0; i < routers.length; i++) {
            if (routers[i] != address(0)) {
                allowedRouters[routers[i]] = true;
                emit RouterWhitelistUpdated(routers[i], true);
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN FUNCTIONS - Executor Management
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Enable or disable executor whitelist
     * @param enabled True to require whitelist, false to allow anyone
     * 
     * @dev When disabled (default), anyone can call execute functions.
     *      When enabled, only allowedExecutors can call execute functions.
     *      Useful if you want to restrict who can use your contract.
     */
    function setExecutorWhitelistEnabled(bool enabled) external onlyOwner {
        executorWhitelistEnabled = enabled;
    }

    /**
     * @notice Add or remove an executor from whitelist
     * @param executor Address to update
     * @param allowed True to allow, false to disallow
     */
    function setExecutorAllowed(address executor, bool allowed) external onlyOwner {
        if (executor == address(0)) revert ZeroAddress();
        allowedExecutors[executor] = allowed;
        emit ExecutorWhitelistUpdated(executor, allowed);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN FUNCTIONS - Token Approvals
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Approve a token for a specific router (one-time setup)
     * @param token ERC20 token address
     * @param router Router address to approve
     * @param amount Amount to approve (use MAX_UINT256 for infinite)
     * 
     * @dev Call this before first arbitrage with each token/router pair.
     *      Infinite approval saves gas on subsequent trades.
     */
    function approveRouter(
        address token, 
        address router, 
        uint256 amount
    ) external onlyOwner {
        if (!allowedRouters[router]) revert RouterNotAllowed(router);
        IERC20(token).forceApprove(router, amount);
    }

    /**
     * @notice Batch approve multiple tokens for multiple routers
     * @param tokens Array of token addresses
     * @param routers Array of router addresses
     * 
     * @dev Approves each token for each router with infinite allowance.
     *      Gas-efficient way to set up multiple approvals at once.
     * 
     *      Example:
     *      tokens = [USDC, WETH, HYPE]
     *      routers = [HyperSwap, Kittenswap]
     *      Result: USDC→HyperSwap, USDC→Kittenswap, WETH→HyperSwap, etc.
     */
    function batchApprove(
        address[] calldata tokens,
        address[] calldata routers
    ) external onlyOwner {
        for (uint256 i = 0; i < tokens.length; i++) {
            for (uint256 j = 0; j < routers.length; j++) {
                if (allowedRouters[routers[j]]) {
                    // Use forceApprove to handle tokens that don't allow approve from non-zero
                    IERC20(tokens[i]).forceApprove(routers[j], MAX_UINT256);
                }
            }
        }
    }

    /**
     * @notice Revoke approval for a token/router pair
     * @param token ERC20 token address
     * @param router Router address
     * 
     * @dev Use if you need to remove a router or in emergency situations.
     */
    function revokeApproval(address token, address router) external onlyOwner {
        IERC20(token).forceApprove(router, 0);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ADMIN FUNCTIONS - Emergency
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Emergency withdraw stuck tokens
     * @param token Token address (use address(0) for native HYPE)
     * 
     * @dev Only owner can call. Use if tokens get stuck due to failed tx or bug.
     *      This is a safety mechanism - should never be needed in normal operation.
     */
    function emergencyWithdraw(address token) external onlyOwner {
        if (token == address(0)) {
            // Withdraw native token (HYPE)
            uint256 balance = address(this).balance;
            (bool success, ) = payable(owner()).call{value: balance}("");
            require(success, "Native transfer failed");
            emit EmergencyWithdraw(token, balance);
        } else {
            // Withdraw ERC20 token
            uint256 balance = IERC20(token).balanceOf(address(this));
            IERC20(token).safeTransfer(owner(), balance);
            emit EmergencyWithdraw(token, balance);
        }
    }

    /**
     * @notice Withdraw specific amount of tokens
     * @param token Token address
     * @param amount Amount to withdraw
     * @param to Recipient address
     */
    function withdrawTo(
        address token, 
        uint256 amount, 
        address to
    ) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
    }
    
    /**
     * @notice Batch withdraw multiple tokens
     * @param tokens Array of token addresses
     * @param amounts Array of amounts (use 0 for full balance)
     * @param to Recipient address
     */
    function batchWithdraw(
        address[] calldata tokens,
        uint256[] calldata amounts,
        address to
    ) external onlyOwner {
        if (tokens.length != amounts.length) revert ArrayLengthMismatch();
        if (to == address(0)) revert ZeroAddress();
        
        for (uint256 i = 0; i < tokens.length; i++) {
            uint256 amount = amounts[i];
            if (amount == 0) {
                amount = IERC20(tokens[i]).balanceOf(address(this));
            }
            if (amount > 0) {
                IERC20(tokens[i]).safeTransfer(to, amount);
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ARBITRAGE FUNCTIONS - Main Entry Points
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Execute a two-leg arbitrage using contract's existing balance
     * @param profitToken Token to measure profit in (usually same as input for circular arb)
     * @param minProfit Minimum profit required - reverts if not met (wei). Ignored if allowLoss=true
     * @param allowLoss If true, allows unprofitable trades (for testing)
     * @param deadline Unix timestamp after which tx reverts (0 = no deadline)
     * @param router1 First swap router address
     * @param swapData1 Encoded swap calldata for router1
     * @param router2 Second swap router address  
     * @param swapData2 Encoded swap calldata for router2
     * @return profit Actual profit earned (can be negative if allowLoss=true)
     * 
     * @dev PREREQUISITES:
     *      - Contract must have tokens (via transfer or pre-funding)
     *      - Routers must be whitelisted
     *      - Tokens must be approved for routers
     * 
     *      CALLDATA ENCODING:
     *      - For UniV3: abi.encodeWithSelector(ISwapRouter.exactInputSingle.selector, params)
     *      - For UniV2: abi.encodeWithSelector(IUniswapV2Router.swapExactTokensForTokens.selector, ...)
     *      - Recipient in swap params should be address(this) (the contract)
     * 
     *      ATOMICITY:
     *      - If swap1 succeeds but swap2 fails → entire tx reverts
     *      - If profit < minProfit (and allowLoss=false) → entire tx reverts
     *      - No partial execution possible
     */
    function executeArbitrage(
        address profitToken,
        uint256 minProfit,
        bool allowLoss,
        uint256 deadline,
        address router1,
        bytes calldata swapData1,
        address router2,
        bytes calldata swapData2
    ) external nonReentrant onlyAllowedExecutor whenNotPaused checkDeadline(deadline) returns (int256 profit) {
        uint256 gasStart = gasleft();
        
        // ─────────────────────────────────────────────────────────────────────
        // STEP 1: Validate routers are whitelisted
        // ─────────────────────────────────────────────────────────────────────
        if (!allowedRouters[router1]) revert RouterNotAllowed(router1);
        if (!allowedRouters[router2]) revert RouterNotAllowed(router2);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 2: Record balance BEFORE swaps
        // ─────────────────────────────────────────────────────────────────────
        uint256 balanceBefore = IERC20(profitToken).balanceOf(address(this));

        // ─────────────────────────────────────────────────────────────────────
        // STEP 3: Execute SWAP 1 (tokenIn → tokenMid)
        // ─────────────────────────────────────────────────────────────────────
        (bool success1, bytes memory returnData1) = router1.call(swapData1);
        if (!success1) revert SwapFailed(1, returnData1);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 4: Execute SWAP 2 (tokenMid → tokenOut)
        // ─────────────────────────────────────────────────────────────────────
        (bool success2, bytes memory returnData2) = router2.call(swapData2);
        if (!success2) revert SwapFailed(2, returnData2);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 5: Verify profit meets minimum requirement (unless allowLoss)
        // ─────────────────────────────────────────────────────────────────────
        uint256 balanceAfter = IERC20(profitToken).balanceOf(address(this));
        
        if (!allowLoss && balanceAfter < balanceBefore + minProfit) {
            revert UnprofitableTrade(balanceBefore, balanceAfter, minProfit);
        }

        // Calculate profit (can be negative)
        profit = int256(balanceAfter) - int256(balanceBefore);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 6: Transfer ALL profit token back to caller
        // ─────────────────────────────────────────────────────────────────────
        if (balanceAfter > 0) {
            IERC20(profitToken).safeTransfer(msg.sender, balanceAfter);
        }

        // ─────────────────────────────────────────────────────────────────────
        // STEP 7: Update stats and emit event
        // ─────────────────────────────────────────────────────────────────────
        totalArbitrages++;
        if (profit > 0) {
            totalProfitWei += uint256(profit);
        }
        
        emit ArbitrageExecuted(
            msg.sender, 
            profitToken, 
            profit, 
            gasStart - gasleft()
        );
    }

    /**
     * @notice Execute arbitrage by first transferring tokens from caller
     * @param inputToken Token to transfer from caller
     * @param inputAmount Amount to transfer (wei)
     * @param profitToken Token to measure profit in (often same as inputToken)
     * @param minProfit Minimum profit required (wei). Ignored if allowLoss=true
     * @param allowLoss If true, allows unprofitable trades (for testing)
     * @param deadline Unix timestamp after which tx reverts (0 = no deadline)
     * @param router1 First swap router
     * @param swapData1 First swap calldata
     * @param router2 Second swap router
     * @param swapData2 Second swap calldata
     * @return profit Actual profit earned (can be negative if allowLoss=true)
     * 
     * @dev PREREQUISITES:
     *      - Caller must have approved this contract for inputToken
     *      - Use when you want to fund arb from your wallet per-trade
     * 
     *      FLOW:
     *      1. Tokens transferred from caller to contract
     *      2. Arbitrage executed
     *      3. All tokens (including profit) returned to caller
     *      4. Any remaining tokens also returned
     */
    function executeArbitrageWithTransfer(
        address inputToken,
        uint256 inputAmount,
        address profitToken,
        uint256 minProfit,
        bool allowLoss,
        uint256 deadline,
        address router1,
        bytes calldata swapData1,
        address router2,
        bytes calldata swapData2
    ) external nonReentrant onlyAllowedExecutor whenNotPaused checkDeadline(deadline) returns (int256 profit) {
        // ─────────────────────────────────────────────────────────────────────
        // STEP 1: Transfer input tokens from caller to this contract
        // ─────────────────────────────────────────────────────────────────────
        IERC20(inputToken).safeTransferFrom(msg.sender, address(this), inputAmount);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 2: Execute the arbitrage (internal call to avoid reentrancy issues)
        // ─────────────────────────────────────────────────────────────────────
        profit = _executeArbitrageInternal(
            profitToken,
            minProfit,
            allowLoss,
            router1,
            swapData1,
            router2,
            swapData2
        );

        // ─────────────────────────────────────────────────────────────────────
        // STEP 3: Return any remaining input tokens (safety measure)
        // ─────────────────────────────────────────────────────────────────────
        if (inputToken != profitToken) {
            uint256 remaining = IERC20(inputToken).balanceOf(address(this));
            if (remaining > 0) {
                IERC20(inputToken).safeTransfer(msg.sender, remaining);
            }
        }
    }

    /**
     * @notice Execute arbitrage with transfer and maxLoss cap enforcement
     * @param inputToken Token to transfer from caller
     * @param inputAmount Amount to transfer (wei)
     * @param profitToken Token to measure profit in (often same as inputToken)
     * @param maxLoss Maximum loss allowed in profitToken (absolute units)
     * @param deadline Unix timestamp after which tx reverts (0 = no deadline)
     * @param router1 First swap router
     * @param swapData1 First swap calldata
     * @param router2 Second swap router
     * @param swapData2 Second swap calldata
     * @return profit Actual profit earned (can be negative up to maxLoss)
     * 
     * @dev PREREQUISITES:
     *      - Caller must have approved this contract for inputToken
     *      - Routers must be whitelisted
     *      - Tokens must be approved for routers
     * 
     *      FLOW:
     *      1. Tokens transferred from caller to contract
     *      2. Arbitrage executed
     *      3. Loss cap enforced (reverts if loss > maxLoss)
     *      4. All tokens (including profit) returned to caller
     */
    function executeArbitrageWithTransferMaxLoss(
        address inputToken,
        uint256 inputAmount,
        address profitToken,
        uint256 maxLoss,
        uint256 deadline,
        address router1,
        bytes calldata swapData1,
        address router2,
        bytes calldata swapData2
    ) external nonReentrant onlyAllowedExecutor whenNotPaused checkDeadline(deadline) returns (int256 profit) {
        uint256 gasStart = gasleft();
        
        // ─────────────────────────────────────────────────────────────────────
        // STEP 1: Validate routers are whitelisted
        // ─────────────────────────────────────────────────────────────────────
        if (!allowedRouters[router1]) revert RouterNotAllowed(router1);
        if (!allowedRouters[router2]) revert RouterNotAllowed(router2);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 2: Pull funds from caller
        // ─────────────────────────────────────────────────────────────────────
        IERC20(inputToken).safeTransferFrom(msg.sender, address(this), inputAmount);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 3: Record balance before (profit token balance)
        // ─────────────────────────────────────────────────────────────────────
        uint256 balanceBefore = IERC20(profitToken).balanceOf(address(this));

        // ─────────────────────────────────────────────────────────────────────
        // STEP 4: Execute swap 1
        // ─────────────────────────────────────────────────────────────────────
        (bool success1, bytes memory returnData1) = router1.call(swapData1);
        if (!success1) revert SwapFailed(1, returnData1);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 5: Execute swap 2
        // ─────────────────────────────────────────────────────────────────────
        (bool success2, bytes memory returnData2) = router2.call(swapData2);
        if (!success2) revert SwapFailed(2, returnData2);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 6: Record balance after
        // ─────────────────────────────────────────────────────────────────────
        uint256 balanceAfter = IERC20(profitToken).balanceOf(address(this));

        // ─────────────────────────────────────────────────────────────────────
        // STEP 7: Enforce maxLoss cap (absolute units in profitToken)
        // ─────────────────────────────────────────────────────────────────────
        if (balanceAfter + maxLoss < balanceBefore) {
            revert ExcessiveLoss(balanceBefore, balanceAfter, maxLoss);
        }

        // ─────────────────────────────────────────────────────────────────────
        // STEP 8: Compute signed profit
        // ─────────────────────────────────────────────────────────────────────
        profit = int256(balanceAfter) - int256(balanceBefore);

        // ─────────────────────────────────────────────────────────────────────
        // STEP 9: Transfer all profitToken balance to caller
        // ─────────────────────────────────────────────────────────────────────
        if (balanceAfter > 0) {
            IERC20(profitToken).safeTransfer(msg.sender, balanceAfter);
        }

        // ─────────────────────────────────────────────────────────────────────
        // STEP 10: Update stats and emit event
        // ─────────────────────────────────────────────────────────────────────
        totalArbitrages++;
        if (profit > 0) {
            totalProfitWei += uint256(profit);
        }
        
        emit ArbitrageExecuted(
            msg.sender, 
            profitToken, 
            profit, 
            gasStart - gasleft()
        );
    }

    /**
     * @notice Internal arbitrage execution (used by external functions)
     * @dev Separated to avoid code duplication and enable internal calls
     */
    function _executeArbitrageInternal(
        address profitToken,
        uint256 minProfit,
        bool allowLoss,
        address router1,
        bytes calldata swapData1,
        address router2,
        bytes calldata swapData2
    ) internal returns (int256 profit) {
        uint256 gasStart = gasleft();
        
        if (!allowedRouters[router1]) revert RouterNotAllowed(router1);
        if (!allowedRouters[router2]) revert RouterNotAllowed(router2);

        uint256 balanceBefore = IERC20(profitToken).balanceOf(address(this));

        (bool success1, bytes memory returnData1) = router1.call(swapData1);
        if (!success1) revert SwapFailed(1, returnData1);

        (bool success2, bytes memory returnData2) = router2.call(swapData2);
        if (!success2) revert SwapFailed(2, returnData2);

        uint256 balanceAfter = IERC20(profitToken).balanceOf(address(this));
        
        if (!allowLoss && balanceAfter < balanceBefore + minProfit) {
            revert UnprofitableTrade(balanceBefore, balanceAfter, minProfit);
        }

        profit = int256(balanceAfter) - int256(balanceBefore);

        if (balanceAfter > 0) {
            IERC20(profitToken).safeTransfer(msg.sender, balanceAfter);
        }

        totalArbitrages++;
        if (profit > 0) {
            totalProfitWei += uint256(profit);
        }
        
        emit ArbitrageExecuted(msg.sender, profitToken, profit, gasStart - gasleft());
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Check if a router is whitelisted
     * @param router Router address to check
     * @return True if allowed
     */
    function isRouterAllowed(address router) external view returns (bool) {
        return allowedRouters[router];
    }

    /**
     * @notice Check if an address is an allowed executor
     * @param executor Address to check
     * @return True if allowed (or if whitelist is disabled)
     */
    function isExecutorAllowed(address executor) external view returns (bool) {
        if (!executorWhitelistEnabled) return true;
        return allowedExecutors[executor];
    }

    /**
     * @notice Get contract's balance of a token
     * @param token Token address
     * @return Balance in wei
     */
    function getBalance(address token) external view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }
    
    /**
     * @notice Get allowance for a token/router pair
     * @param token Token address
     * @param router Router address
     * @return Current allowance
     */
    function getRouterAllowance(address token, address router) external view returns (uint256) {
        return IERC20(token).allowance(address(this), router);
    }

    /**
     * @notice Get stats
     * @return _totalArbitrages Number of successful arbitrages
     * @return _totalProfitWei Total profit in wei (note: mixed tokens, for reference only)
     * @return _paused Whether contract is paused
     */
    function getStats() external view returns (
        uint256 _totalArbitrages,
        uint256 _totalProfitWei,
        bool _paused
    ) {
        return (totalArbitrages, totalProfitWei, paused);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // RECEIVE FUNCTION
    // ═══════════════════════════════════════════════════════════════════════════
    
    /**
     * @notice Allow contract to receive native HYPE
     * @dev Needed for scenarios involving WHYPE unwrap
     */
    receive() external payable {}

    // ═══════════════════════════════════════════════════════════════════════════
    // FUTURE: FLASH LOAN SUPPORT (Hyperlend)
    // ═══════════════════════════════════════════════════════════════════════════
    
    /*
     * To add flash loan support later, implement:
     * 
     * 1. Add IFlashLoanSimpleReceiver interface:
     *    
     *    function executeOperation(
     *        address asset,
     *        uint256 amount,
     *        uint256 premium,
     *        address initiator,
     *        bytes calldata params
     *    ) external returns (bool);
     * 
     * 2. Add flash loan entry point:
     *    
     *    function executeFlashArbitrage(
     *        address flashLoanPool,    // Hyperlend Pool
     *        address borrowToken,      // Token to borrow
     *        uint256 borrowAmount,     // Amount to borrow
     *        bytes calldata arbParams  // Encoded: router1, data1, router2, data2, minProfit
     *    ) external;
     * 
     * 3. In executeOperation callback:
     *    - Decode arbParams
     *    - Execute swaps
     *    - Approve Pool to pull repayment (amount + premium)
     *    - Keep profit
     * 
     * Hyperlend flash loan fee: 0.04%
     * Hyperlend Pool address: [TO BE ADDED]
     */
}
