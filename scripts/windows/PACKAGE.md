# Cupola for Windows

This folder holds Cupola, the host your iPhone and Chrome extension talk to. Everything it needs is
inside: its own Node, the Cupola server and the screen-sharing helper. Nothing else is downloaded
when you install it.

## Install

1. Unzip the whole folder somewhere you can find again, such as Downloads.
2. Open PowerShell in the unzipped folder and run:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   ```

   Cupola goes to `%LOCALAPPDATA%\Programs\Cupola`. Its `bin` folder is added to your PATH for new
   terminals, and Cupola starts by itself when you sign in to Windows (a Task Scheduler task for
   your account only; no administrator rights are needed).
3. In a new terminal, the first time only: `cupola init`, `cupola start`, then `cupola pair` to pair your
   phone.

Options: `-Prefix <folder>` installs somewhere else; `-NoService` skips starting at sign-in;
`-NoStart` leaves Cupola stopped; `-Python <python.exe>` sets up Python for the screen-sharing
helper.

## Windows says it protected your PC

This build is not signed yet, so Windows may stop it the first time:

- **"Windows protected your PC" (Microsoft Defender SmartScreen):** choose **More info**, check that
  the app is the one you downloaded, then **Run anyway**.
- **PowerShell says running scripts is disabled:** run the command above, which allows this one
  script for this one run. It does not change your settings.
- **Files downloaded from the internet are blocked:** if PowerShell refuses `install.ps1` as
  "not digitally signed", right-click the zip, choose **Properties**, tick **Unblock**, and unzip it
  again. Or run `Get-ChildItem -Recurse | Unblock-File` in the unzipped folder.
- **Smart App Control is on** (Windows 11, Settings > Privacy & security > Windows Security > App &
  browser control): it blocks unsigned files and cannot be told to allow one app. This build cannot run
  there until it is signed.

Only do this for a zip you got from the Cupola release page; `cupola-package.json` lists the
SHA-256 of every file in it.

## Upgrading

Run the new `install.ps1` the same way. Cupola stops, its files are replaced and it starts again.
Your data folder, `%LOCALAPPDATA%\Wonder` (or `WONDER_DATA_DIR`), is never touched by the
installer, so paired phones, the host key and settings carry over. This includes an install of the
earlier Cupola host (`cupola.exe` and `wonderd.exe`): those two files are removed and the sign-in
task now starts the new host.

## Removing

`cupola stop`, `cupola service uninstall`, then delete `%LOCALAPPDATA%\Programs\Cupola`. Delete
`%LOCALAPPDATA%\Wonder` too only if you want to forget your paired devices.
