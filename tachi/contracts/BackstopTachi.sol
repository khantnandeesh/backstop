// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Backstop on Tachi (EVM on Bitcoin Signet).
//
// Tachi's EVM has no native value inside contracts yet: every balance reads zero
// and any call that sends value fails. The Hedera vault (../../contracts/BackstopVault.sol)
// moves native HBAR with msg.value, so it cannot work here unchanged. This file is the
// same market with the money moved to an ERC-20: premiums, collateral and claims are
// paid in a test token whose unit is one sat. Gas is still paid in real signet sats.

interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @notice Test settlement token. 8 decimals, so 1 unit = 1 sat and 1e8 units = 1 BTC.
///         It is NOT bridged bitcoin and has no value; the whole supply is minted to the deployer.
contract TestSats is IERC20 {
    string public constant name = "Backstop Test BTC";
    string public constant symbol = "bBTC";
    uint8 public constant decimals = 8;
    uint256 public totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(uint256 supply) {
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external override returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external override returns (bool) {
        uint256 a = allowance[from][msg.sender];
        require(a >= value, "allowance");
        if (a != type(uint256).max) allowance[from][msg.sender] = a - value;
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) internal {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// @notice Operator-reported price feed with the Chainlink read interface.
///         There is no Chainlink (or any other) oracle on Tachi, so one key, the
///         reporter, pushes the price. Whoever holds that key decides every settlement.
contract ReportedFeed is IAggregatorV3 {
    address public immutable reporter;
    uint8 public immutable override decimals;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public round;

    event Reported(uint80 indexed round, int256 answer, uint256 updatedAt);

    constructor(uint8 _decimals, int256 _answer) {
        reporter = msg.sender;
        decimals = _decimals;
        _set(_answer);
    }

    function set(int256 _answer) external {
        require(msg.sender == reporter, "not reporter");
        _set(_answer);
    }

    function _set(int256 _answer) internal {
        require(_answer > 0, "bad answer");
        answer = _answer;
        updatedAt = block.timestamp;
        round += 1;
        emit Reported(round, _answer, block.timestamp);
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (round, answer, updatedAt, updatedAt, round);
    }
}

/// @title BackstopVaultBTC
/// @notice The Backstop cover vault, settled in an ERC-20 instead of the native coin.
///         An underwriter agent signs quotes off-chain; a buyer agent pays the premium
///         on-chain to open a policy; at expiry anyone can settle the policy against the
///         feed and the vault pays the claim. Amounts are in token units (sats).
contract BackstopVaultBTC {
    struct Quote {
        address buyer;
        address feed; // price feed the policy settles against
        bool isPut; // true: pays if price falls below strike; false: pays if it rises above
        uint256 notional; // covered amount, token units
        uint256 premium; // price of the cover, token units
        uint256 maxPayout; // collateral locked for this policy, token units
        int256 strike; // in feed decimals
        uint64 duration; // seconds from purchase to expiry
        uint64 validUntil; // quote expiry (unix seconds)
        uint256 nonce;
        bytes32 rationale; // hash of the underwriter agent's decision record
    }

    struct Policy {
        address buyer;
        address feed;
        bool isPut;
        bool settled;
        uint64 start;
        uint64 expiry;
        uint256 notional;
        uint256 premium;
        uint256 maxPayout;
        int256 strike;
        int256 settlePrice;
        uint256 payout;
        bytes32 rationale;
    }

    IERC20 public immutable token;
    address public immutable owner;
    address public immutable underwriter; // key the underwriter agent signs quotes with
    uint256 public locked; // collateral reserved for open policies
    Policy[] public policies;
    mapping(uint256 => bool) public nonceUsed;
    mapping(address => bool) public feedAllowed;

    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event FeedSet(address indexed feed, bool allowed);
    event CoverBought(
        uint256 indexed id,
        address indexed buyer,
        address indexed feed,
        bool isPut,
        uint256 notional,
        uint256 premium,
        uint256 maxPayout,
        int256 strike,
        uint64 expiry,
        bytes32 rationale
    );
    event CoverSettled(uint256 indexed id, int256 settlePrice, uint256 payout, address settler);

    constructor(IERC20 _token, address _underwriter) {
        token = _token;
        owner = msg.sender;
        underwriter = _underwriter;
    }

    /// @notice Add collateral. The caller must have approved the vault first.
    function deposit(uint256 amount) external {
        require(token.transferFrom(msg.sender, address(this), amount), "pull failed");
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external {
        require(msg.sender == owner, "not owner");
        require(token.balanceOf(address(this)) >= locked + amount, "collateral locked");
        require(token.transfer(owner, amount), "transfer failed");
        emit Withdrawn(owner, amount);
    }

    function setFeed(address feed, bool allowed) external {
        require(msg.sender == owner, "not owner");
        feedAllowed[feed] = allowed;
        emit FeedSet(feed, allowed);
    }

    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), q));
    }

    /// @notice Buyer accepts a signed quote by paying the premium (pulled with transferFrom).
    function buyCover(Quote calldata q, bytes calldata sig) external returns (uint256 id) {
        require(msg.sender == q.buyer, "not quote buyer");
        require(block.timestamp <= q.validUntil, "quote expired");
        require(feedAllowed[q.feed], "feed not allowed");
        require(!nonceUsed[q.nonce], "nonce used");
        require(q.strike > 0 && q.duration > 0 && q.maxPayout > 0, "bad quote");
        require(_recover(quoteDigest(q), sig) == underwriter, "bad signature");
        nonceUsed[q.nonce] = true;

        require(token.transferFrom(msg.sender, address(this), q.premium), "premium not paid");
        locked += q.maxPayout;
        require(token.balanceOf(address(this)) >= locked, "insufficient collateral");

        id = policies.length;
        uint64 expiry = uint64(block.timestamp) + q.duration;
        policies.push(
            Policy({
                buyer: q.buyer,
                feed: q.feed,
                isPut: q.isPut,
                settled: false,
                start: uint64(block.timestamp),
                expiry: expiry,
                notional: q.notional,
                premium: q.premium,
                maxPayout: q.maxPayout,
                strike: q.strike,
                settlePrice: 0,
                payout: 0,
                rationale: q.rationale
            })
        );
        emit CoverBought(id, q.buyer, q.feed, q.isPut, q.notional, q.premium, q.maxPayout, q.strike, expiry, q.rationale);
    }

    /// @notice Permissionless settlement against the feed once the policy has expired.
    function settle(uint256 id) external returns (uint256 payout) {
        Policy storage p = policies[id];
        require(!p.settled, "already settled");
        require(block.timestamp >= p.expiry, "not expired");
        (, int256 price, , , ) = IAggregatorV3(p.feed).latestRoundData();
        require(price > 0, "bad oracle price");

        payout = payoutAt(p.isPut, p.notional, p.strike, price);
        if (payout > p.maxPayout) payout = p.maxPayout;

        p.settled = true;
        p.settlePrice = price;
        p.payout = payout;
        locked -= p.maxPayout;
        if (payout > 0) require(token.transfer(p.buyer, payout), "payout failed");
        emit CoverSettled(id, price, payout, msg.sender);
    }

    /// @notice Amount of token that makes the buyer whole at `price`.
    function payoutAt(bool isPut, uint256 notional, int256 strike, int256 price) public pure returns (uint256) {
        if (isPut) {
            if (price >= strike) return 0;
            return (notional * uint256(strike - price)) / uint256(price);
        } else {
            if (price <= strike) return 0;
            return (notional * uint256(price - strike)) / uint256(strike);
        }
    }

    function policyCount() external view returns (uint256) {
        return policies.length;
    }

    function freeCollateral() external view returns (uint256) {
        return token.balanceOf(address(this)) - locked;
    }

    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        require(sig.length == 65, "bad sig length");
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        return ecrecover(ethHash, v, r, s);
    }
}
