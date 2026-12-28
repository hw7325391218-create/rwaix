// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Local ERC-4337-shaped entrypoint and account.
/// @dev This is not the canonical EntryPoint and it is not a public bundler.
///      It checks nonce, expiry, scope, and the account signature, then executes.
contract EntryPoint4337 {
    struct UserOperation {
        address sender;
        uint256 nonce;
        bytes callData;
        uint64 validUntil;
        bytes32 scopeHash;
        bytes signature;
    }

    /// @dev Has to remain for making the call and for finishing afterwards.
    uint256 private constant GAS_RESERVE = 10_000;

    mapping(address => uint256) public nonces;

    error BadNonce();
    error CallFailed();
    error GasTooLow();

    event OperationHandled(address indexed sender, uint256 nonce, bool success);

    function getUserOpHash(UserOperation calldata op) public view returns (bytes32) {
        return keccak256(abi.encode(op.sender, op.nonce, keccak256(op.callData), op.validUntil, op.scopeHash, block.chainid, address(this)));
    }

    /// @notice The hash to sign for `handleOpOnce`. A signature for one of the two functions fails in the other.
    function getUserOpOnceHash(UserOperation calldata op, uint256 callGasLimit) public view returns (bytes32) {
        return keccak256(abi.encode(getUserOpHash(op), callGasLimit));
    }

    /// @notice Reverts as a whole if the call fails. The operation stays valid and anyone can send it again until
    ///         `validUntil`, or until another operation has used the nonce.
    function handleOp(UserOperation calldata op) external {
        if (op.nonce != nonces[op.sender]) revert BadNonce();
        SimpleAccount(payable(op.sender)).validateUserOp(op, getUserOpHash(op));
        nonces[op.sender] = op.nonce + 1;
        (bool ok,) = op.sender.call(op.callData);
        if (!ok) revert CallFailed();
    }

    /// @notice Uses up the operation even if its call fails, so that nobody can send it again.
    /// @dev The signer chooses this, together with the gas limit. If the sender could choose the gas, anyone could use up
    ///      an operation by sending too little.
    function handleOpOnce(UserOperation calldata op, uint256 callGasLimit) external returns (bool success) {
        address sender = op.sender;
        if (op.nonce != nonces[sender]) revert BadNonce();
        SimpleAccount(payable(sender)).validateUserOp(op, getUserOpOnceHash(op, callGasLimit));
        nonces[sender] = op.nonce + 1;
        bytes memory data = op.callData;
        // The EVM passes on at most 63/64 of the remaining gas, and does not fail if that is less than the limit.
        if (gasleft() - gasleft() / 64 < callGasLimit + GAS_RESERVE) revert GasTooLow();
        assembly ("memory-safe") {
            success := call(callGasLimit, sender, 0, add(data, 32), mload(data), 0, 0)
        }
        emit OperationHandled(sender, op.nonce, success);
    }
}

/// @dev The session scope is only a label here. It does not limit what the session key can call. See ScopedAccount.
contract SimpleAccount {
    address public immutable owner;
    address public immutable sessionKey;
    uint64 public immutable sessionExpiry;
    bytes32 public immutable sessionScope;
    address public immutable entryPoint;

    error Unauthorized();
    error Expired();
    error Scope();
    error CallFailed();
    error ZeroAddress();

    constructor(address owner_, address entryPoint_, address sessionKey_, uint64 sessionExpiry_, bytes32 sessionScope_) {
        if (owner_ == address(0) || entryPoint_ == address(0)) revert ZeroAddress();
        owner = owner_;
        entryPoint = entryPoint_;
        sessionKey = sessionKey_;
        sessionExpiry = sessionExpiry_;
        sessionScope = sessionScope_;
    }

    function validateUserOp(EntryPoint4337.UserOperation calldata op, bytes32 userOpHash) external view {
        if (msg.sender != entryPoint) revert Unauthorized();
        if (block.timestamp > op.validUntil) revert Expired();
        address signer = _recover(userOpHash, op.signature);
        if (signer == owner) return;
        if (sessionKey == address(0) || signer == address(0) || signer != sessionKey) revert Unauthorized();
        if (block.timestamp > sessionExpiry || op.validUntil > sessionExpiry) revert Expired();
        if (op.scopeHash != sessionScope) revert Scope();
        _checkSessionCall(op.callData);
    }

    function _checkSessionCall(bytes calldata callData) internal view virtual {}

    function execute(address target, uint256 value, bytes calldata data) external {
        if (target == address(0)) revert ZeroAddress();
        if (msg.sender != entryPoint && msg.sender != owner) revert Unauthorized();
        (bool ok,) = target.call{value: value}(data);
        if (!ok) revert CallFailed();
    }

    function _recover(bytes32 hash, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v != 27 && v != 28) return address(0);
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(hash, v, r, s);
    }
}

/// @notice Account whose session key can call one function of one contract, without value.
/// @dev The scope is derived from the call that it allows. It does not limit the arguments. The owner is not limited.
contract ScopedAccount is SimpleAccount {
    constructor(
        address owner_,
        address entryPoint_,
        address sessionKey_,
        uint64 sessionExpiry_,
        address target,
        bytes4 selector
    ) SimpleAccount(owner_, entryPoint_, sessionKey_, sessionExpiry_, keccak256(abi.encode(target, selector))) {}

    function _checkSessionCall(bytes calldata callData) internal view override {
        if (bytes4(callData) != this.execute.selector) revert Scope();
        (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
        if (value != 0 || data.length < 4) revert Scope();
        if (keccak256(abi.encode(target, bytes4(data))) != sessionScope) revert Scope();
    }
}
