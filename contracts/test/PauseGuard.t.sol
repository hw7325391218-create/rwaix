// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PauseGuard} from "../src/PauseGuard.sol";
import {Roles} from "../src/Roles.sol";
import {RwaixToken} from "../src/RwaixToken.sol";

contract PauseGuardTest is Test {
    address admin = address(0xA11CE);
    address guardian = address(0x60A8D);

    RwaixToken token;
    PauseGuard guard;
    bytes32 pauser;

    function setUp() public {
        vm.warp(1_790_000_000);
        token = new RwaixToken(admin);
        guard = new PauseGuard(token, guardian);
        pauser = token.PAUSER();
        vm.startPrank(admin);
        token.grantRole(pauser, address(guard));
        token.revokeRole(pauser, admin);
        vm.stopPrank();
    }

    function test_directPausesCanBeRenewedWithoutEnd() public {
        RwaixToken direct = new RwaixToken(admin);
        vm.startPrank(admin);
        for (uint256 i; i < 10; i++) {
            direct.emergencyPause();
            vm.warp(direct.pausedUntil() - 1);
        }
        vm.expectRevert(Roles.Paused.selector);
        direct.transfer(guardian, 0);
        vm.stopPrank();
    }

    function test_targetStaysOpenForThreeTimesTheLengthOfAPause() public {
        uint64 start = uint64(vm.getBlockTimestamp());
        vm.startPrank(guardian);
        guard.pause(7 days);
        assertEq(token.pausedUntil(), start + 7 days);
        vm.expectRevert(Roles.Paused.selector);
        token.transfer(admin, 0);

        vm.warp(start + 7 days);
        token.transfer(admin, 0);
        vm.expectRevert(abi.encodeWithSelector(PauseGuard.TooSoon.selector, start + 28 days));
        guard.pause(1);
        vm.warp(start + 28 days - 1);
        vm.expectRevert(abi.encodeWithSelector(PauseGuard.TooSoon.selector, start + 28 days));
        guard.pause(1);
        vm.warp(start + 28 days);
        guard.pause(1);
        assertEq(token.pausedUntil(), start + 28 days + 1);
        vm.stopPrank();
    }

    function test_pauseCanBeExtendedToSevenDaysInTotal() public {
        uint64 start = uint64(vm.getBlockTimestamp());
        vm.startPrank(guardian);
        guard.pause(1 days);
        vm.warp(start + 12 hours);
        guard.pause(2 days);
        vm.warp(start + 2 days);
        vm.expectRevert(PauseGuard.TooLong.selector);
        guard.pause(5 days + 1);
        guard.pause(5 days);
        assertEq(token.pausedUntil(), start + 7 days);
        guard.pause(1 days);
        assertEq(token.pausedUntil(), start + 3 days);
        assertEq(guard.openUntil(), start + 12 days);
        vm.stopPrank();
    }

    function test_shortPauseLeavesTimeToActAndEarlyEndCounts() public {
        uint64 start = uint64(vm.getBlockTimestamp());
        vm.startPrank(guardian);
        guard.pause(1);
        assertEq(guard.openUntil(), start + 1 + 1 hours);
        vm.warp(start + 1 + 1 hours);
        guard.pause(7 days);
        vm.warp(start + 1 + 1 hours + 1 days);
        guard.unpause();
        assertEq(token.pausedUntil(), 0);
        token.transfer(admin, 0);
        assertEq(guard.openUntil(), start + 1 + 1 hours + 4 days);
        vm.warp(start + 2 days);
        // Ending a pause that is over does not shorten the waiting time.
        guard.unpause();
        assertEq(guard.openUntil(), start + 1 + 1 hours + 4 days);
        vm.stopPrank();
    }

    function test_onlyTheGuardianAndOnlyValidDurations() public {
        vm.startPrank(admin);
        vm.expectRevert(PauseGuard.Unauthorized.selector);
        guard.pause(1 days);
        vm.expectRevert(PauseGuard.Unauthorized.selector);
        guard.unpause();
        vm.expectRevert(abi.encodeWithSelector(Roles.Unauthorized.selector, pauser));
        token.emergencyPause();
        vm.stopPrank();

        vm.startPrank(guardian);
        vm.expectRevert(Roles.PauseDuration.selector);
        guard.pause(0);
        vm.expectRevert(PauseGuard.TooLong.selector);
        guard.pause(7 days + 1);
        vm.expectRevert();
        guard.pause(type(uint64).max);
        vm.stopPrank();
        assertEq(token.pausedUntil(), 0);

        vm.expectRevert(PauseGuard.ZeroAddress.selector);
        new PauseGuard(token, address(0));
        vm.expectRevert(PauseGuard.ZeroAddress.selector);
        new PauseGuard(RwaixToken(address(0)), guardian);
    }

    /// @dev Whatever the guardian tries, the target is open for three times as long as it is paused. Only the last pause
    ///      may still lack its open time.
    function testFuzz_guardianCannotKeepTheTargetClosed(uint32[32] calldata waits, uint32[32] calldata durations, uint32 unpauses) public {
        uint256 paused;
        uint256 open;
        vm.startPrank(guardian);
        for (uint256 i; i < waits.length; i++) {
            uint256 time = vm.getBlockTimestamp();
            uint256 next = time + (waits[i] % 9 days) + 1;
            uint256 until = token.pausedUntil();
            uint256 end = until < time ? time : until > next ? next : until;
            paused += end - time;
            open += next - end;
            vm.warp(next);
            if (unpauses & (1 << i) != 0 && durations[i] % 3 == 0) guard.unpause();
            else try guard.pause(uint64(durations[i] % 8 days)) {} catch {}
        }
        assertLe(3 * paused, open + 3 * uint256(token.MAX_PAUSE()));
    }
}
