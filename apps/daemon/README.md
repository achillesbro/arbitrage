# Hyperliquid Core WebSocket Daemon

Persistent WebSocket daemon for Hyperliquid Core that maintains real-time connections and caches market data, order fills, and balances.

## Features

- **Persistent WebSocket connection** to `wss://api.hyperliquid.xyz/ws`
- **Real-time subscriptions**: `allMids`, `userFills`, `spotClearinghouseState`
- **In-memory caches** for market data, fills, and balances
- **IPC server** for CLI/service communication (Unix socket or TCP)
- **Automatic reconnection** with exponential backoff
- **IPv4-first DNS** with public resolver fallback
- **Proxy support** via `HTTPS_PROXY`/`HTTP_PROXY` environment variables
- **Non-fatal errors**: daemon continues running even if WS/IPC fails

## Usage

### Start Daemon

```bash
# Set wallet address in .env or environment
export WALLET_ADDRESS=0xYourCoreWalletAddress

# Start daemon
pnpm daemon

# With debug logging
pnpm daemon:dev
```

### Check Health

```bash
pnpm daemon:health
```

Expected output:
```json
{"id":"1","ok":true,"result":{"connected":true,"lastError":null,"unixSocketPath":"/tmp/hyperswap-USER/core-ws.sock","tcpPort":null}}
```

### Stop Daemon

```bash
# Find and kill the process
ps aux | grep "node.*index.ts" | grep -v grep | awk '{print $2}' | xargs kill
```

## IPC Endpoints

The daemon exposes an IPC server for communication:

- **Unix socket**: `/tmp/hyperswap-$USER/core-ws.sock` (preferred)
- **TCP fallback**: `127.0.0.1:59731+` (if Unix socket fails)

Discovery file: `/tmp/hyperswap-$USER/daemon.json`

### Available Methods

- `health` - Get daemon status and connection info
- `waitFill` - Wait for order fill
- `waitForBalanceIncrease` - Wait for balance increase
- `getBestBidAsk` - Get best bid/ask for a coin
- `getBalance` - Get balance for user/token
- `subscribeL2Book` - Subscribe to L2 book for a coin
- `unsubscribeL2Book` - Unsubscribe from L2 book

## Environment Variables

- `WALLET_ADDRESS` - Core wallet address (required)
- `HYPER_DAEMON_TOKEN` - Optional auth token (auto-generated if not set)
- `HYPER_DAEMON_PORT` - TCP port for IPC (default: 59731)
- `HTTPS_PROXY` / `HTTP_PROXY` - Proxy server for WebSocket connections
- `LOG_LEVEL` - Logging level (default: `info`, use `debug` for verbose)

## macOS Permission Requirements

If you encounter `EPERM: operation not permitted` errors:

### Unix Socket Permissions

The daemon creates `/tmp/hyperswap-$USER/` with 0700 permissions. If you see permission errors:

1. Check if `/tmp` is writable:
   ```bash
   ls -ld /tmp
   ```

2. Try creating the directory manually:
   ```bash
   mkdir -p /tmp/hyperswap-$USER
   chmod 700 /tmp/hyperswap-$USER
   ```

### TCP Port Binding

If TCP ports are blocked with `EPERM`:

1. **Check firewall settings**: System Settings → Network → Firewall
2. **Check for other restrictions**: Some macOS security policies block localhost binding
3. **Try a different port range**: Set `HYPER_DAEMON_PORT=50000` or higher

### Network Connectivity

If DNS resolution fails (`getaddrinfo ENOTFOUND`):

1. **Check network connection**
2. **Try IPv4-only**: The daemon uses IPv4-first DNS by default
3. **Set public DNS**: The daemon automatically uses `1.1.1.1` and `8.8.8.8` as fallback
4. **Check proxy settings**: If behind a proxy, set `HTTPS_PROXY` environment variable

## Architecture

```
┌─────────────┐
│   Daemon    │
│  Process    │
└──────┬──────┘
       │
       ├──► IPC Server (Unix/TCP)
       │    └──► Discovery file
       │
       └──► WebSocket Client
            ├──► allMids subscription
            ├──► userFills subscription
            └──► spotClearinghouseState subscription
```

## Troubleshooting

### Daemon won't start

- Check `WALLET_ADDRESS` is set in `.env` or environment
- Check logs for specific error messages
- Verify Node.js version (requires Node 18+)

### IPC connection refused

- Check if daemon is running: `ps aux | grep "node.*index.ts"`
- Check discovery file: `cat /tmp/hyperswap-$USER/daemon.json`
- Verify socket/port permissions
- Try health check: `pnpm daemon:health`

### WebSocket connection fails

- Check network connectivity
- Verify DNS resolution: `nslookup api.hyperliquid.xyz`
- Check proxy settings if behind firewall
- Review logs for specific error messages

### Multiple daemon processes

If you see multiple daemon processes:

```bash
# Kill all daemon processes
ps aux | grep "node.*index.ts" | grep -v grep | awk '{print $2}' | xargs kill -9
```

## Development

### File Structure

- `src/index.ts` - Daemon entry point
- `src/state.ts` - State management and WS connection loop
- `src/ipcServer.ts` - IPC server implementation
- `health.cjs` - Health check utility

### Building

```bash
pnpm build
```

### Testing

```bash
# Start daemon
pnpm daemon

# In another terminal, check health
pnpm daemon:health

# Check logs
tail -f /tmp/hyperswap-$USER/daemon.log  # if logging to file
```

## Notes

- The daemon **never exits** on WebSocket errors - it continuously retries
- IPC server starts **before** WebSocket connection, so health checks work even if WS is down
- Discovery file is updated whenever IPC endpoint changes
- Token authentication is optional but recommended for security
