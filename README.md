# AFK Client

Keep several Minecraft accounts online on a server at once, with as little of your PC as possible. No game is
started: each account is a lightweight connection that answers the server the way the game does, moves a little now
and then, and comes back on its own when it is kicked.

![The Accounts page: the server, every account with its state, health, food and items, one inventory opened, and chat underneath](docs/accounts.png)

## Get it

Download `AfkClient-<version>.zip` from the [latest release](../../releases/latest), unzip it anywhere and run
`AfkClient.exe`. Nothing is installed; Node.js comes inside the `engine` folder.

- **Windows 10 or 11, 64-bit.**
- **Java Edition 1.21.8, 1.21.9, 1.21.10, 1.21.11 and 26.1.** *Auto* asks the server which one it runs.
- **The exe is not signed**, so Windows SmartScreen asks before the first start ("More info", then "Run anyway").
  `SHA256SUMS.txt` on the release page has the zip's hash, and the release is built from this source by GitHub
  (`.github/workflows/release.yml`).

## Use

1. **Add accounts:** **Add account** takes a Microsoft account (you sign in on Microsoft's own page with a code; this
   app never sees a password) or, for offline-mode servers, a name.
2. **Connect:** type the server, tick the accounts and press **Connect**. They join one at a time, the login delay
   apart.
3. **Watch them:** the table shows each account's state, world, health, food, items, position and how long it has been
   online. Health and food turn amber, then red, when they run low; **Full** in amber means nothing more is picked up.
4. **Chat:** under the table, what the accounts see. A message or a /command goes out from the ticked ones;
   **Repeat** sends lines on a timer.

Ctrl+1, 2 and 3 open the pages, Ctrl+F finds in chat and Ctrl+D drops the ticked accounts' items (press it twice).

## What it does

- **Anti-AFK:** at random times it looks around, swings an arm, jumps in place or crouches for a moment, with the
  game's own movement. It can also hold sneak, respawn after dying and accept server resource packs (without
  downloading them).
- **Reconnects:** a kicked or dropped account comes back after the wait you set. Accounts dropped together come back
  one by one, so the server does not refuse them for logging in too fast. It stops for good after a ban (if you want),
  "logged in from another location", "not whitelisted" or a wrong version.
- **Commands:** a list to run after joining, and another after being moved to a different world or server (a lobby
  or proxy sending the account somewhere, for example back to the hub after a restart).
- **Chat that servers accept:** chat and commands are signed and acknowledged exactly as the game does it, so
  accounts are not kicked for "Chat message validation failure".
- **What each account carries:** click the item count to open its inventory in place, laid out as in the game, with
  the totals per item and what it wears.
- **Drop all items:** one button per account, or one for all the ticked ones, throws every stack in the hotbar, main
  inventory and offhand, a stack at a time like Ctrl+Q in the game. Worn armour stays on. It asks for a second click
  first, so one stray click does nothing.
- **Every disconnect is written down:** on the Disconnects page and in `disconnects.log`, with how long the account
  was online and the reason the server gave. The same reason again within an hour is counted on one row, a kick that
  stops an account for good (a ban) is red, and the tab counts the new ones.
- **The tray:** closing the window keeps the accounts online (if you want), and the app can bring back the accounts
  that were online when it last closed.

![The Disconnects page](docs/disconnects.png)

![The Settings page](docs/settings.png)

## What to expect

- **Light:** no world is kept in memory. One account is about 90 MB in all; 30 accounts are about 170 MB and under a tenth of
  one CPU core. The view distance is 2 chunks unless you set more.
- **It is a client, not a player.** It does not walk, fight or follow anything. It stays where it spawned.
- **Use it where it is allowed.** Some servers forbid AFK clients or more than one account per person.

## Where your data is

Everything the app keeps is in `%APPDATA%\AfkClient`, never next to the program:

- `settings.json`: the accounts' names and your settings.
- `signins.dat`: the Microsoft sign-ins, encrypted with Windows' own data protection, so only your Windows account
  on that PC can read them. Copying the program to another PC carries no sign-ins with it.
- `disconnects.log`: when each account dropped, and why.

Deleting the program folder and that folder removes everything.

## What is inside, and its licences

The window is .NET (MIT). The engine runs on [Node.js](https://nodejs.org) (MIT) with
[minecraft-protocol](https://github.com/PrismarineJS/node-minecraft-protocol) (BSD 3-Clause),
[prismarine-auth](https://github.com/PrismarineJS/prismarine-auth) (MIT, the Microsoft sign-in) and
[minecraft-data](https://github.com/PrismarineJS/minecraft-data) (MIT), and the libraries they use, all under
permissive licences (MIT, BSD, ISC, Apache 2.0). Each one's licence text is in its folder under
`engine\node_modules`, and Node.js's in `engine\LICENSE`.

Not affiliated with Mojang or Microsoft.
