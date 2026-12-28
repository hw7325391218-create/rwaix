// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Roles} from "./Roles.sol";

/// @notice Holds PAUSER on one contract and limits how much of the time its guardian can keep that contract paused.
/// @dev `Roles` limits each pause, but a PAUSER can start the next one at once. After a pause, this contract keeps the
///      target open for at least three times as long as it was paused, and for at least an hour.
///      The limit holds only while no other account has PAUSER. DEFAULT_ADMIN can grant that role again.
contract PauseGuard {
    uint64 public constant OPEN_FACTOR = 3;
    uint64 public constant MIN_OPEN = 1 hours;

    Roles public immutable target;
    address public immutable guardian;

    /// @notice Start and end of the current or latest pause.
    uint64 public startedAt;
    uint64 public endsAt;

    error Unauthorized();
    error ZeroAddress();
    error TooSoon(uint64 openUntil);
    error TooLong();

    event PausedUntil(uint64 endsAt);

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert Unauthorized();
        _;
    }

    constructor(Roles target_, address guardian_) {
        if (address(target_) == address(0) || guardian_ == address(0)) revert ZeroAddress();
        target = target_;
        guardian = guardian_;
    }

    /// @notice The guardian cannot start a new pause before this time.
    function openUntil() public view returns (uint64) {
        uint64 open = OPEN_FACTOR * (endsAt - startedAt);
        return endsAt + (open > MIN_OPEN ? open : MIN_OPEN);
    }

    /// @notice Pauses the target from now on for `duration`, or changes the end of the current pause.
    ///         However often it is extended, a pause ends at most `MAX_PAUSE` after its start.
    function pause(uint64 duration) external onlyGuardian {
        uint64 time = uint64(block.timestamp);
        if (time >= endsAt) {
            if (time < openUntil()) revert TooSoon(openUntil());
            startedAt = time;
        }
        endsAt = time + duration;
        if (endsAt - startedAt > target.MAX_PAUSE()) revert TooLong();
        emit PausedUntil(endsAt);
        target.pause(duration);
    }

    function unpause() external onlyGuardian {
        uint64 time = uint64(block.timestamp);
        if (time < endsAt) endsAt = time;
        emit PausedUntil(time);
        target.unpause();
    }
}
