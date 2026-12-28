// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {EntryPoint4337, ScopedAccount, SimpleAccount} from "../src/EntryPoint4337.sol";

contract Counter {
    uint256 public value;
    function bump() external payable { value += 1; }
    function set(uint256 value_) external { value = value_; }
}

contract Shop {
    bool public open;
    uint256 public sold;

    function setOpen(bool open_) external { open = open_; }

    function buy() external {
        require(open, "closed");
        sold += 1;
    }
}

/// @dev Accepts every operation and records how much gas its call received.
contract GasMeter {
    uint256 public received;

    function validateUserOp(EntryPoint4337.UserOperation calldata, bytes32) external pure {}

    fallback() external { received = gasleft(); }
}

contract Account4337Test is Test {
    function test_sessionKeyScopeExpiryAndNonce() public {
        uint256 ownerKey = 0xA11CE;
        uint256 sessionKey = 0xBEEF;
        address owner = vm.addr(ownerKey);
        address session = vm.addr(sessionKey);
        EntryPoint4337 entry = new EntryPoint4337();
        bytes32 scope = keccak256("render");
        SimpleAccount account = new SimpleAccount(owner, address(entry), session, uint64(block.timestamp + 1 days), scope);
        Counter counter = new Counter();
        bytes memory callData = abi.encodeWithSelector(SimpleAccount.execute.selector, address(counter), 0, abi.encodeWithSelector(Counter.bump.selector));
        EntryPoint4337.UserOperation memory op = EntryPoint4337.UserOperation({
            sender: address(account),
            nonce: 0,
            callData: callData,
            validUntil: uint64(block.timestamp + 1 hours),
            scopeHash: scope,
            signature: ""
        });
        bytes32 hash = entry.getUserOpHash(op);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sessionKey, hash);
        op.signature = abi.encodePacked(r, s, v);
        entry.handleOp(op);
        assertEq(counter.value(), 1);
        vm.expectRevert(EntryPoint4337.BadNonce.selector);
        entry.handleOp(op);
        op.nonce = 1;
        op.scopeHash = keccak256("other");
        hash = entry.getUserOpHash(op);
        (v, r, s) = vm.sign(sessionKey, hash);
        op.signature = abi.encodePacked(r, s, v);
        vm.expectRevert(SimpleAccount.Scope.selector);
        entry.handleOp(op);
        op.scopeHash = scope;
        op.validUntil = uint64(block.timestamp + 3 days);
        hash = entry.getUserOpHash(op);
        (v, r, s) = vm.sign(sessionKey, hash);
        op.signature = abi.encodePacked(r, s, v);
        vm.expectRevert(SimpleAccount.Expired.selector);
        entry.handleOp(op);
    }

    uint256 constant OWNER_KEY = 0xA11CE;
    uint256 constant SESSION_KEY = 0xBEEF;

    function _sign(uint256 key, bytes32 hash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
        return abi.encodePacked(r, s, v);
    }

    function _op(EntryPoint4337 entry, SimpleAccount account, bytes memory callData) internal view returns (EntryPoint4337.UserOperation memory) {
        return EntryPoint4337.UserOperation({
            sender: address(account),
            nonce: entry.nonces(address(account)),
            callData: callData,
            validUntil: uint64(block.timestamp + 1 hours),
            scopeHash: account.sessionScope(),
            signature: ""
        });
    }

    function _execute(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(SimpleAccount.execute, (target, value, data));
    }

    function test_scopedAccountLimitsWhatTheSessionKeyCanCall() public {
        EntryPoint4337 entry = new EntryPoint4337();
        Counter counter = new Counter();
        Counter other = new Counter();
        address session = vm.addr(SESSION_KEY);
        uint64 expiry = uint64(block.timestamp + 1 days);
        ScopedAccount account = new ScopedAccount(vm.addr(OWNER_KEY), address(entry), session, expiry, address(counter), Counter.bump.selector);
        vm.deal(address(account), 1 ether);
        assertEq(account.sessionScope(), keccak256(abi.encode(address(counter), Counter.bump.selector)));

        bytes memory bump = abi.encodeCall(Counter.bump, ());
        bytes[7] memory refused = [
            _execute(address(counter), 0, abi.encodeCall(Counter.set, (7))),
            _execute(address(other), 0, bump),
            _execute(address(counter), 1, bump),
            _execute(address(counter), 0, ""),
            abi.encodeWithSignature("owner()"),
            bump,
            bytes("")
        ];
        for (uint256 i; i < refused.length; i++) {
            EntryPoint4337.UserOperation memory bad = _op(entry, account, refused[i]);
            bad.signature = _sign(SESSION_KEY, entry.getUserOpHash(bad));
            vm.expectRevert(SimpleAccount.Scope.selector);
            entry.handleOp(bad);
        }

        EntryPoint4337.UserOperation memory op = _op(entry, account, _execute(address(counter), 0, bump));
        op.signature = _sign(SESSION_KEY, entry.getUserOpHash(op));
        entry.handleOp(op);
        assertEq(counter.value(), 1);

        // Three bytes would reach the fallback function, even if the missing fourth byte of the selector is zero.
        ScopedAccount zero = new ScopedAccount(vm.addr(OWNER_KEY), address(entry), session, expiry, address(counter), 0x9c0e3f00);
        op = _op(entry, zero, _execute(address(counter), 0, hex"9c0e3f"));
        op.signature = _sign(SESSION_KEY, entry.getUserOpHash(op));
        vm.expectRevert(SimpleAccount.Scope.selector);
        entry.handleOp(op);

        // The scope binds the session key only.
        op = _op(entry, account, _execute(address(counter), 1, bump));
        op.signature = _sign(OWNER_KEY, entry.getUserOpHash(op));
        entry.handleOp(op);
        assertEq(counter.value(), 2);
        assertEq(address(counter).balance, 1);
    }

    /// @dev The check decodes the call, and `execute` decodes it again. Both have to see the same target and function.
    function test_scopedAccountReadsUnusualEncodingsLikeExecute() public {
        EntryPoint4337 entry = new EntryPoint4337();
        Counter counter = new Counter();
        ScopedAccount account = new ScopedAccount(
            vm.addr(OWNER_KEY), address(entry), vm.addr(SESSION_KEY), uint64(block.timestamp + 1 days), address(counter), Counter.bump.selector
        );
        bytes memory bump = abi.encodePacked(uint256(4), bytes32(Counter.bump.selector));
        bytes memory set = abi.encodePacked(uint256(36), Counter.set.selector, uint256(7), bytes28(0));
        bytes memory head = abi.encodePacked(SimpleAccount.execute.selector, abi.encode(address(counter), 0));

        // The usual place holds the forbidden call, and the offset points behind it to the allowed one.
        EntryPoint4337.UserOperation memory op = _op(entry, account, abi.encodePacked(head, uint256(0x60 + set.length), set, bump));
        op.signature = _sign(SESSION_KEY, entry.getUserOpHash(op));
        entry.handleOp(op);
        assertEq(counter.value(), 1);

        op = _op(entry, account, abi.encodePacked(head, uint256(0x60 + bump.length), bump, set));
        op.signature = _sign(SESSION_KEY, entry.getUserOpHash(op));
        vm.expectRevert(SimpleAccount.Scope.selector);
        entry.handleOp(op);
        assertEq(counter.value(), 1);
    }

    function test_failedOperationCanBeSentAgainUnlessTheSignerForbidsIt() public {
        EntryPoint4337 entry = new EntryPoint4337();
        Shop shop = new Shop();
        SimpleAccount account = new SimpleAccount(vm.addr(OWNER_KEY), address(entry), address(0), 0, bytes32(0));
        bytes memory buy = _execute(address(shop), 0, abi.encodeCall(Shop.buy, ()));

        EntryPoint4337.UserOperation memory op = _op(entry, account, buy);
        op.signature = _sign(OWNER_KEY, entry.getUserOpHash(op));
        vm.expectRevert(EntryPoint4337.CallFailed.selector);
        entry.handleOp(op);
        assertEq(entry.nonces(address(account)), 0);
        // This signature cannot be used in the other function.
        vm.expectRevert(SimpleAccount.Unauthorized.selector);
        entry.handleOpOnce(op, 100_000);

        op.signature = _sign(OWNER_KEY, entry.getUserOpOnceHash(op, 100_000));
        vm.expectRevert(SimpleAccount.Unauthorized.selector);
        entry.handleOp(op);
        vm.expectRevert(SimpleAccount.Unauthorized.selector);
        entry.handleOpOnce(op, 99_999);
        vm.expectEmit(address(entry));
        emit EntryPoint4337.OperationHandled(address(account), 0, false);
        assertFalse(entry.handleOpOnce(op, 100_000));
        assertEq(entry.nonces(address(account)), 1);

        shop.setOpen(true);
        vm.expectRevert(EntryPoint4337.BadNonce.selector);
        entry.handleOpOnce(op, 100_000);
        assertEq(shop.sold(), 0);

        op = _op(entry, account, buy);
        op.signature = _sign(OWNER_KEY, entry.getUserOpOnceHash(op, 100_000));
        assertTrue(entry.handleOpOnce(op, 100_000));
        assertEq(shop.sold(), 1);
        assertEq(entry.nonces(address(account)), 2);
    }

    /// @dev Whoever sends the operation chooses the gas. Too little must not use up the operation.
    function test_senderCannotUseUpAnOperationWithTooLittleGas() public {
        EntryPoint4337 entry = new EntryPoint4337();
        GasMeter meter = new GasMeter();
        uint256 limit = 400_000;
        // Copying long data costs gas as well, and that has to happen before the remaining gas is compared.
        EntryPoint4337.UserOperation memory op = EntryPoint4337.UserOperation(address(meter), 0, new bytes(200_000), 0, 0, "");
        bytes memory call = abi.encodeCall(EntryPoint4337.handleOpOnce, (op, limit));

        // Find the smallest amount of gas with which the operation is accepted.
        uint256 refused = 0;
        uint256 accepted = 2_000_000;
        while (accepted - refused > 1) {
            uint256 middle = (accepted + refused) / 2;
            uint256 snapshot = vm.snapshotState();
            (bool sent,) = address(entry).call{gas: middle}(call);
            vm.revertToState(snapshot);
            if (sent) accepted = middle;
            else refused = middle;
        }
        assertGt(refused, limit);
        (bool ok, bytes memory result) = address(entry).call{gas: refused}(call);
        assertFalse(ok);
        assertEq(bytes4(result), EntryPoint4337.GasTooLow.selector);
        assertEq(entry.nonces(address(meter)), 0);

        (ok,) = address(entry).call{gas: accepted}(call);
        assertTrue(ok);
        assertEq(entry.nonces(address(meter)), 1);
        assertGt(meter.received(), limit - 200, "an accepted operation gets the gas that was signed");
    }
}
