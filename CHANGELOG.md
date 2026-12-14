# Changelog

All notable changes to Fuochista are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Fuochista now lives at `fuochista.fabiolazzaroni.dev`; the old `fuochista.lazzaroni.io` redirects there. On each phone, log in again, reinstall the PWA from the new address and turn notifications back on: the app, the login and the push subscriptions are tied to the old address.

### Fixed

- Status screen: tapping "refresh" always reads the Stove, even right after opening the app or after a command's confirming read; opening the app still reuses a reading younger than 30 s (#14).
- Program editor: the 30-minute gap between ignition and shutdown is measured in real time on the Sunday the clocks go forward, so a pair like 01:50 and 03:10 (20 real minutes apart that day) is rejected, with a message explaining why (#13).

## [0.2.0] - 2026-11-30

### Added

- Fuochista service with an installable PWA: household members created from the command line log in and stay logged in; Docker and Dokku deploy (#3).
- Stove status screen: state, power, fan, water temperature setpoint and actual, time of the last read; read on opening, on "refresh", and every 5 minutes with the Stove off or 2 with it on, through a TypeScript Agua IOT client with a cached register map (#4).
- Program editor: create, edit and delete each Stove's weekly Programs of day groups and Steps, validated against the Stove's ranges and the 30-minute gap between ignition and shutdown (across midnight, day groups and the end of the week); choose a Stove's Active Program, pause and resume it (#8).
- Push notifications: each household member turns them on per device from the PWA; a Stove alarm is notified once per alarm, a cloud unreachable for more than 20 minutes once (suggesting the module's Wi-Fi setup from the official app), and its return; VAPID keys from the environment, `npm run vapid-keys` to generate them (#5).
- Manual controls: switch the Stove on and off, set power, fan (off included) and water temperature from the PWA, offering only values inside the Stove's ranges. Only the changed fields are written; each command shows pending, confirmed or failed, is confirmed by a read about 30 s later and retried once, an ignition counts as confirmed once the Stove leaves OFF within 5 minutes, and an unconfirmed command is notified (#6).
- Stove protections on every command: ignition and shutdown at least 30 minutes apart in both directions (counting switches made outside Fuochista once a read reveals them), ignition only from OFF, only switching off while in alarm, and at most 20 writes per hour across the account (notified once when the cap is hit). A blocked command tells why in the PWA (#7).
- Programs run: at each Step's time (Europe/Rome, daylight saving included) Fuochista reads the Stove and writes only the Step's values that differ, through the same protections and confirmation as manual commands. A manual change stays until the next Step; activating or resuming a Program takes effect at its next Step, and a paused one sends nothing. A Step that can't be applied is retried for 15 minutes, then notified as a Skipped Step; a "switch off" Step is retried until it succeeds; a restart doesn't replay past Steps; a Step in the hour skipped or repeated by a clock change runs once (#9).
- Stove Chrono kept off: the first time Fuochista reads a Stove it switches the built-in Chrono off, confirmed like any command, and remembers it across restarts; from then on it never writes the Chrono again, but notifies once each time a read finds it switched back on, and the status screen shows when it is on (#10).
- The 30-minute gap between ignition and shutdown survives restarts and redeploys: each Stove's last ignition and shutdown, sent by Fuochista or revealed by a read, is remembered (#12).
- Each Stove has its own ranges for power, fan and water temperature, as the Stove itself declares them, with fan off still allowed. Manual commands, saving a Program and choosing or resuming one are checked against them (a Program that no longer fits says why; pausing is always allowed), and a Step that doesn't fit is notified at once as a Skipped Step without reaching the Stove. The PWA offers only values inside them (#11).

## [0.1.1] - 2026-11-26

### Added

- README with disclaimer and prerequisites, and the MIT license.

## [0.1.0] - 2026-11-26

### Added

- M0 feasibility spike on the Micronova cloud: read-only and controlled-write scripts, findings in `docs/platform.md` (#1).

[Unreleased]: https://github.com/fakkio/fuochista/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/fakkio/fuochista/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/fakkio/fuochista/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/fakkio/fuochista/releases/tag/v0.1.0
