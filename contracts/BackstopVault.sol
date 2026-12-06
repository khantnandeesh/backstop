// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Chainlink-style price feed (live on Hedera testnet/mainnet).
interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title BackstopVault
/// @notice Collateral vault for a price-cover market between AI agents.
///         An underwriter agent signs quotes off-chain; a buyer agent pays the
///         premium on-chain to open a policy; at expiry anyone can settle the
///         policy against the on-chain oracle and the vault pays the claim.
///         All amounts are in the chain's native unit as seen by the EVM
///         (tinybars on Hedera).
contract BackstopVault {
    struct Quote {
        address buyer;
        address feed; // price feed the policy settles against
        bool isPut; // true: pays if price falls below strike; false: pays if it rises above
        uint256 notional; // covered amount, native units
        uint256 premium; // price of the cover, native units
        uint256 maxPayout; // collateral locked for this policy, native units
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

    address public owner;
    address public underwriter; // key the underwriter agent signs quotes with
    uint256 public locked; // collateral reserved for open policies
    uint256 public premiumsEarned;
    uint256 public claimsPaid;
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

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(address _underwriter) payable {
        owner = msg.sender;
        underwriter = _underwriter;
    }

    receive() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    function deposit() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external onlyOwner {
        require(address(this).balance >= locked + amount, "collateral locked");
        (bool ok, ) = payable(owner).call{value: amount}("");
        require(ok, "transfer failed");
        emit Withdrawn(owner, amount);
    }

    function setFeed(address feed, bool allowed) external onlyOwner {
        feedAllowed[feed] = allowed;
        emit FeedSet(feed, allowed);
    }

    function setUnderwriter(address u) external onlyOwner {
        underwriter = u;
    }

    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), q));
    }

    /// @notice Buyer accepts a signed quote by paying the premium.
    function buyCover(Quote calldata q, bytes calldata sig) external payable returns (uint256 id) {
        require(msg.sender == q.buyer, "not quote buyer");
        require(msg.value == q.premium, "wrong premium");
        require(block.timestamp <= q.validUntil, "quote expired");
        require(feedAllowed[q.feed], "feed not allowed");
        require(!nonceUsed[q.nonce], "nonce used");
        require(q.strike > 0 && q.duration > 0 && q.maxPayout > 0, "bad quote");
        require(_recover(quoteDigest(q), sig) == underwriter, "bad signature");
        nonceUsed[q.nonce] = true;

        locked += q.maxPayout;
        require(address(this).balance >= locked, "insufficient collateral");
        premiumsEarned += q.premium;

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

    /// @notice Permissionless settlement against the oracle once the policy has expired.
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
        if (payout > 0) {
            claimsPaid += payout;
            (bool ok, ) = payable(p.buyer).call{value: payout}("");
            require(ok, "payout failed");
        }
        emit CoverSettled(id, price, payout, msg.sender);
    }

    /// @notice Amount of native token that makes the buyer whole at `price`.
    function payoutAt(bool isPut, uint256 notional, int256 strike, int256 price) public pure returns (uint256) {
        if (isPut) {
            if (price >= strike) return 0;
            // holder of `notional` lost (strike-price)/strike of its value; top up in native units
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
        return address(this).balance - locked;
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

/// Test-only feed used for local runs.
contract MockFeed is IAggregatorV3 {
    int256 public answer;
    uint256 public updatedAt;
    uint8 public immutable override decimals;

    constructor(uint8 _decimals, int256 _answer) {
        decimals = _decimals;
        answer = _answer;
        updatedAt = block.timestamp;
    }

    function set(int256 _answer) external {
        answer = _answer;
        updatedAt = block.timestamp;
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}
