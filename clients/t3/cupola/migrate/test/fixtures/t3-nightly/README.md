# A T3 Code Nightly home

`statev2.sqlite` is T3 Code's database as the installed T3 Code Nightly wrote it; `VERSION` names
the build and how many migrations it had run. It holds only what `build.sh` made: four Projects
under `/tmp/cupola-t3nightly-fixture` and five chats answered by `kiro-cli-stub.py`.

`build.sh` rebuilds it (macOS with "T3 Code (Nightly).app"; exit 75 without it). It never reads or
writes `~/.t3`, makes no network or model call, and removes its throwaway folders. Rebuild it when
T3 Code Nightly has moved on and the import should be checked against the newer schema; thread ids
change on every build, so tests find threads by title. See `../../../t3import.md`.

Since the pull of T3 Code v0.1.11 (102 migrations) this home (100) is **older** than the server, and
no T3 Code was ahead of v0.1.11 that day. `t3importNightly.test.ts` imports it as it is (T3's
migrations run on the copy) and, for the newer path, staged as a later T3 Code's home. Rebuild it
on a Mac once Nightly has a migration v0.1.11 lacks, and point the newer case at the real file again.
