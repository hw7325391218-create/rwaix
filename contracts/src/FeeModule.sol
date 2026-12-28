// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Roles} from "./Roles.sol";
import {TokenRegistry} from "./TokenRegistry.sol";

/// @notice Fee quotes, reservations, and coverage.
/// @dev Rights-distribution obligations cannot be drawn here. OUTCOME_UNKNOWN keeps coverage until OUTCOME_RESOLVER
///      has recorded what became of the payment.
contract FeeModule is Roles {
    enum Kind {
        None,
        Service,
        NetworkFee,
        Rights
    }
    enum Outcome {
        None,
        Reserved,
        Unknown,
        Confirmed,
        Failed
    }

    struct Obligation {
        Kind kind;
        bytes32 assetId;
        uint256 approved;
        uint256 covered;
        bool hasUnknown;
        bool exists;
    }

    struct Quote {
        bytes32 assetId;
        address token;
        uint8 decimals_;
        uint256 maxDebit;
        uint256 settled;
        uint256 consumed;
        uint64 expiry;
        bytes32 obligationId;
        bool exists;
    }

    struct Attempt {
        bytes32 obligationId;
        bytes32 assetId;
        uint256 amount;
        Outcome outcome;
        bool exists;
    }

    /// @notice Nobody has this role after deployment. Keep it apart from FEE_OPERATOR, which starts the payments.
    bytes32 public constant OUTCOME_RESOLVER = keccak256("OUTCOME_RESOLVER");

    TokenRegistry public immutable registry;
    mapping(bytes32 => Obligation) public obligations;
    mapping(bytes32 => Quote) public quotes;
    mapping(bytes32 => Attempt) public attempts;
    /// @notice Number of attempts per obligation whose outcome is unknown.
    mapping(bytes32 => uint256) public openUnknowns;
    /// @notice The quote that an attempt draws on. Zero if there is none.
    mapping(bytes32 => bytes32) public quoteOf;

    error NotFound();
    error StateConflict();
    error FeeRightMismatch();
    error AssetMismatch();
    error DecimalsMismatch();
    error QuoteExpired();
    error PriceDeviation();
    error Overspend();
    error OutcomeUnknown();
    error DuplicateAttempt();

    event Reserved(bytes32 indexed obligationId, bytes32 indexed attemptId, uint256 amount);
    event OutcomeChanged(bytes32 indexed attemptId, Outcome outcome);

    constructor(address admin, TokenRegistry registry_) {
        registry = registry_;
        _grant(DEFAULT_ADMIN, admin);
        _grant(FEE_OPERATOR, admin);
        _grant(PAUSER, admin);
    }

    function openObligation(bytes32 id, Kind kind, bytes32 assetId, uint256 approved) external onlyRole(FEE_OPERATOR) whenNotPaused {
        if (obligations[id].exists) revert StateConflict();
        if (kind == Kind.None) revert StateConflict();
        obligations[id] = Obligation(kind, assetId, approved, 0, false, true);
    }

    function acceptQuote(
        bytes32 quoteId,
        bytes32 assetId,
        address token,
        uint8 decimals_,
        uint256 maxDebit,
        uint256 settled,
        uint64 expiry,
        bytes32 obligationId
    ) external onlyRole(FEE_OPERATOR) whenNotPaused {
        // `quoteOf` uses zero for attempts without a quote.
        if (quoteId == bytes32(0) || quotes[quoteId].exists) revert StateConflict();
        TokenRegistry.Asset memory asset = registry.get(assetId);
        if (!asset.exists || asset.token != token) revert AssetMismatch();
        if (asset.decimals != decimals_) revert DecimalsMismatch();
        Obligation storage obligation = obligations[obligationId];
        if (!obligation.exists) revert NotFound();
        if (obligation.kind == Kind.Rights) revert FeeRightMismatch();
        if (obligation.assetId != assetId) revert AssetMismatch();
        if (block.timestamp > expiry) revert QuoteExpired();
        if (settled > maxDebit) revert PriceDeviation();
        quotes[quoteId] = Quote(assetId, token, decimals_, maxDebit, settled, 0, expiry, obligationId, true);
    }

    function reserveQuote(bytes32 quoteId, bytes32 attemptId, uint256 executionDebit) external onlyRole(FEE_OPERATOR) whenNotPaused {
        Quote storage quote = quotes[quoteId];
        if (!quote.exists) revert NotFound();
        if (block.timestamp > quote.expiry) revert QuoteExpired();
        if (executionDebit > quote.maxDebit) revert PriceDeviation();
        _reserve(quote.obligationId, attemptId, quote.assetId, quote.settled);
        quote.consumed += quote.settled;
        // Several attempts may share a quote, but together they stay within the amount that was accepted.
        if (quote.consumed > quote.maxDebit) revert Overspend();
        quoteOf[attemptId] = quoteId;
    }

    function reserve(bytes32 obligationId, bytes32 attemptId, bytes32 assetId, uint256 amount) external onlyRole(FEE_OPERATOR) whenNotPaused {
        _reserve(obligationId, attemptId, assetId, amount);
    }

    function markUnknown(bytes32 attemptId) external onlyRole(FEE_OPERATOR) whenNotPaused {
        Attempt storage attempt = attempts[attemptId];
        if (!attempt.exists || attempt.outcome == Outcome.Failed || attempt.outcome == Outcome.Confirmed) revert StateConflict();
        if (attempt.outcome != Outcome.Unknown) openUnknowns[attempt.obligationId] += 1;
        attempt.outcome = Outcome.Unknown;
        obligations[attempt.obligationId].hasUnknown = true;
        emit OutcomeChanged(attemptId, Outcome.Unknown);
    }

    /// @notice Records the outcome of an unknown payment, after the original transaction has been looked up.
    /// @param executed An executed payment keeps its coverage. A failed one releases it.
    function resolveUnknown(bytes32 attemptId, bool executed) external onlyRole(OUTCOME_RESOLVER) whenNotPaused {
        Attempt storage attempt = attempts[attemptId];
        if (attempt.outcome != Outcome.Unknown) revert StateConflict();
        openUnknowns[attempt.obligationId] -= 1;
        // Other unknown payments of the same obligation still block it.
        if (openUnknowns[attempt.obligationId] == 0) obligations[attempt.obligationId].hasUnknown = false;
        if (executed) {
            attempt.outcome = Outcome.Confirmed;
            emit OutcomeChanged(attemptId, Outcome.Confirmed);
        } else {
            _fail(attemptId);
        }
    }

    function confirmFailed(bytes32 attemptId) external onlyRole(FEE_OPERATOR) whenNotPaused {
        Attempt storage attempt = attempts[attemptId];
        if (!attempt.exists) revert NotFound();
        if (attempt.outcome == Outcome.Unknown || obligations[attempt.obligationId].hasUnknown) revert OutcomeUnknown();
        // Failing an attempt twice would release coverage that belongs to another attempt.
        if (attempt.outcome != Outcome.Reserved) revert StateConflict();
        _fail(attemptId);
    }

    function coverage(bytes32 obligationId) external view returns (uint256) {
        return obligations[obligationId].covered;
    }

    /// @dev Releases the coverage, and gives the amount back to the quote it came from.
    function _fail(bytes32 attemptId) internal {
        Attempt storage attempt = attempts[attemptId];
        obligations[attempt.obligationId].covered -= attempt.amount;
        bytes32 quoteId = quoteOf[attemptId];
        if (quoteId != bytes32(0)) quotes[quoteId].consumed -= attempt.amount;
        attempt.outcome = Outcome.Failed;
        emit OutcomeChanged(attemptId, Outcome.Failed);
    }

    function _reserve(bytes32 obligationId, bytes32 attemptId, bytes32 assetId, uint256 amount) internal {
        Obligation storage obligation = obligations[obligationId];
        if (!obligation.exists) revert NotFound();
        if (obligation.kind == Kind.Rights) revert FeeRightMismatch();
        if (obligation.hasUnknown) revert OutcomeUnknown();
        if (obligation.assetId != assetId) revert AssetMismatch();
        if (attempts[attemptId].exists) revert DuplicateAttempt();
        if (obligation.covered + amount > obligation.approved) revert Overspend();
        obligation.covered += amount;
        attempts[attemptId] = Attempt(obligationId, assetId, amount, Outcome.Reserved, true);
        emit Reserved(obligationId, attemptId, amount);
    }
}
