# A T3 Code home written by the previous stable release

`statev2.sqlite` is T3 Code's database as the release Cupola was pinned to **before** the last
pull wrote it; `VERSION` names that release and how many migrations it had run. It holds what
`build.sh` made: four Projects under `/tmp/cupola-t3import-fixture` and six threads (four chats, a
helper thread and a fork) answered by T3's test provider (recorded sessions, no model call).

`../../t3importPreviousRelease.test.ts` imports it with the importer built on the current pin: T3's
migrations bring the copy up to date and every thread comes over as that release recorded it.

Rebuild it in each pull, **from the tree before the import** (a home must be written by the old
release's own code, which is gone from `upstream/` afterwards):

    git worktree add --detach /tmp/t3-old-tree <the commit before the pull>
    bash clients/t3/cupola/migrate/test/fixtures/t3-previous-release/build.sh /tmp/t3-old-tree

It never reads or writes `~/.t3` and makes no network or model call. Thread ids are the same on
every build (the builder's seeds are fixed).
