# Office shuttle reservations

Free, mobile-first reservation system for the company shuttle. Run: `npm install && npm start`, open http://localhost:3000. Delete `shuttle.db` after upgrading.
Dev login: admin / admin1234 (the super admin). There is no default driver account. Employees register themselves.
Production env: `NODE_ENV=production`, `JWT_SECRET`, `ADMIN_PASSWORD` (first start), `PUBLIC_URL` (address employees use, encoded in the van QR), `FORCE_HTTPS=1` (only once served over HTTPS), optional `OFFICE_NAME`, `ADMIN_USERNAME`, `DB_PATH`, `PORT`.

## Scope
- **Landing page is the login.** Employees register with their name, username and password (typed twice). No email address and no client name is collected (they start as SO) and sign in. After registering, a pop-up shows the username and password with a Copy to clipboard button and a reminder to save them somewhere safe. Everything is tied to the account; each user sees and can cancel only their own reservations. There is no reservation lookup.
- **Operating days:** Monday to Friday only (batches are created for weekdays; calendar weekends are disabled; Special Trips also reject weekends). Times use UTC+08:00 (Philippines, Singapore, Kuala Lumpur), on the server clock.
- **Shuttle:** office to Clark Main Gate, 14 per van. Batches 3:00, 3:30, 4:00, 4:30 PM. Booking is for today only, opens at 12:00 PM and closes at each batch's departure. One seat per employee per batch.
- **2nd van:** only the 4:00 PM batch. Until 2:00 PM it accepts up to 28 seats and the 2nd van is added automatically past 14. After 2:00 PM, if 14 or fewer are reserved, the batch stays at 14.
- **Special Trips:** a section for BMGO-Internal users (and admins). Choose a date, a start time and a required end time to the minute, with no time-of-day limit. The driver is busy only for that window, so others can still book other special trips; overlapping requests are rejected. If the errand finishes early, tap Done in My trips to record the actual end and free the driver. Both the employee and the admin who booked it for them can mark it Done (or cancel it); an admin sees the trips they booked for others under My trips and in the admin calendar.
- **User levels:** SO, BMGO-Internal, Admin (Driver is assigned by the super admin). The default admin account is the **super admin**. Any admin can see and edit other users' levels and navigation sections, but nobody can edit the super admin. Admin is only for BMGO-Internal employees (an SO must be made BMGO-Internal first). You can't change your own level or the driver account. Changes apply immediately and are enforced on the server.
- **Visual confirmation:** every booking, cancellation, Done, boarding (QR or manual) and admin action ends in a full-screen green check-mark screen, and failures show a full-screen red cross with the reason. Pages show a loading spinner while they load, an inline error if they can't, and a friendly empty state when there's nothing to show. Buttons lock while a request is in progress, so double taps can't send it twice.
- **Passwords:** every user has a **Settings** page (top bar) with Change my password. If someone forgets their password, an admin clicks **Reset password** next to their name in the admin page's user list: a one-time temporary password is shown to the admin to pass on, and the user must set a new password the first time they sign in. Nobody can reset the super admin's password except the super admin, via Settings.
- **QR boarding:** the QR is stuck in the van (admin prints Van 1 / Van 2). The signed-in passenger scans it; their reservation for the nearest batch (30 minutes either side of departure) becomes **boarded**, with time and van. The driver sees a live list and can board someone manually.
- **No-show label:** once the boarding window closes (30 minutes after departure), a reservation that never boarded shows **No-show** to the admin (calendar, batch summary) and the driver (list), and **missed boarding** to the employee in My trips. Before that it stays a normal reservation. The status itself remains confirmed, so seat counts and cancellation rules are unchanged.
- **Admin:** calendar view (weekdays) with each day's batches, passengers, boarded status and special trips; cancel any reservation; manage users; print van QR codes from the separate **Van QR** tab.
- **Admins are internal employees too:** they see Admin, Shuttle, Special Trips and My trips, and book for themselves like any BMGO-Internal employee. In the Shuttle and Special Trips tabs a **Book for** menu lists employees (SO and BMGO-Internal users only, never admins or the driver). It is the failover for when the system fails on an employee's own device: the admin books for them, ignoring the booking window, seat limits, weekday/shift and busy-driver checks, and the reservation is marked "booked by admin".
- Cancellation by the employee up to 2 hours before departure (admin can cancel any time).

## Limitations
One shared driver login; no live tracking; no email/SMS notifications; no email verification or emailed "forgot password" link (an admin resets passwords instead); the van QR is a static sticker (a reservation and the 30-minute window are still required); single SQLite server; no automated tests or backups.

## API
Auth: POST /api/auth/register, /login; GET /api/me, /api/config · Shuttle: GET /api/trips; POST /api/bookings; GET /api/bookings; DELETE /api/bookings/:id; POST /api/board · Special Trips: GET /api/errands/busy?date; POST/GET /api/errands; DELETE /api/errands/:id; POST /api/errands/:id/done · Driver: GET /api/driver/trips, /manifest/:id; POST /api/driver/board · Admin: GET /api/admin/stats, /users, /month, /day, /van-qr; PATCH /api/admin/users/:id; POST /api/admin/override/shuttle, /override/special; DELETE /api/admin/bookings/:id, /errands/:id

## Resetting a password from the command line
Use this when nobody can sign in as the user (for example the super admin forgot their password). Run it in the project folder:
```
npm run set-password -- admin
```
It asks for the new password twice (typed as `*`). Options: `npm run set-password -- <username> <new-password>` (password in the command, visible in your history) and `--force-change` (the user must pick their own password at next sign-in). Needs 8+ characters. Safe to run while the app is running; set `DB_PATH` first if you use a custom database location.

## Special Trip titles
There are no built-in titles. An admin (or the super admin) sets up the list in the admin page under **Special Trip titles** (add, edit, delete). Everyone with Special Trips access can tick one or more titles when booking, and can also type a new one and press Add, which saves it for everyone. Editing a title changes the option for future bookings only; trips already booked keep their title.

## Drivers
There is no default driver account. A driver registers like any employee; the **super admin** then sets their level to **Driver** in the admin page's user list (only the super admin can assign or remove drivers). Drivers see their own page: **My special trips** (today and upcoming trips assigned to them, with time, title, booker and status) and the shuttle **Boarding** list. When anyone books a special trip they choose which assigned driver to book, and each driver can only be booked once for any time slot. The "Driver busy" list on the Special Trips tab shows each booking's time, title, booker and driver.

## Special trips with several titles and people
A special trip can have **several titles** (tick them, e.g. Equipment pick-up + Groceries + RCBC + Customs clearance; type a new one and press Add to save it for everyone) and **several people** in charge (tick everyone going; the booker is pre-ticked). The people on a trip also see it in My trips. Admins can mark any started special trip **Done** or cancel it from the calendar's day view.

## Users tab
The admin's **Users** tab lists everyone with search, a level filter and "Show more". **Manage** opens a pop-up to change the level and navigation sections or reset the password.

## Booking a special trip
Titles and people are picked from dropdowns that open as tick lists. The title list has an Add box for a new title. Besides the registered people you can type **other people** (names separated by commas) who aren't users; they are saved only on that trip and never added to any list. Start and end times use the device's time picker with no step or time-of-day limit.

## Managing a user
In the admin **Users** tab, **Manage** lets an admin change a user's full name, username, level and navigation sections, or reset the password. A reset shows a one-time temporary password with a **Copy to clipboard** button. Past bookings keep the name they were made under.

## Editing and cancelling trips
In **My trips**, a special trip has an **Edit** button for the person who booked it (or the person it was booked for, or an admin): add or change the places (titles), the people on the trip, the other people typed in, and the notes. The time (same day) and the driver can be changed too, with the same driver clash check. **Every cancellation can record a reason (optional)** (shuttle seat, special trip, and admin cancellations); it shows on the cancelled card and in the admin calendar's day view.

## Running as a Windows service (starts with Windows, runs in the background)
1. Open **Command Prompt as Administrator** in the project folder (a short path such as `C:\shuttle` works best, not Downloads).
2. Optional settings (only the ones you use): `set JWT_SECRET=a-long-random-text`, `set PUBLIC_URL=http://192.168.1.25:3000`, `set PORT=3000`, `set NODE_ENV=production`, `set ADMIN_PASSWORD=...`.
3. `npm install` then `npm run service:install`. It installs, starts the service and sets it to start automatically.
4. To change a setting or remove the service: `npm run service:uninstall` (your data in `shuttle.db` is kept), set the new values, then install again.
5. Allow the port once so phones can connect: `netsh advfirewall firewall add rule name="Office Shuttle" dir=in action=allow protocol=TCP localport=3000`.
6. Restart, stop or check it in the Windows **Services** app (look for "Office Shuttle"). Its logs are in the `daemon` folder inside the project. Do not delete that folder while the service is installed.
7. Updating the app: stop the service in Services, unzip the new files over the folder, run `npm install`, then start the service again.
Other options: Windows Task Scheduler (simple, no extra software) or NSSM (a free service wrapper). On Linux use systemd.

## Session security
- **Inactivity limits on every sign-in:** SO, BMGO-Internal and Driver 15 minutes, Admin 10 minutes, Super admin 5 minutes. Clicks, taps, keys and scrolling keep a session alive; background refreshes do not.
- **Warning and Stay logged in:** one minute before the limit a pop-up counts down; **Stay logged in** extends the session. At zero the user is signed out automatically and told why.
- **Single active session:** by default an admin account can only be signed in on one device; signing in again ends the other session. Set `SINGLE_SESSION=all` to apply this to everyone, or `SINGLE_SESSION=off` to turn it off.
- **Immediate invalidation:** sessions end at once when the user signs out, changes their password (other devices), has their password reset by an admin, or is disabled or deleted. Session tokens are random, stored only as a hash on the server, and checked on every request.

## Users, access levels and driver maintenance
- **Users tab:** **+ Add User** creates an account by hand (a temporary password is shown once with a copy button; the user must change it at first sign-in). **Manage** edits the full name, username and **Access Level**, can disable the account, reset the password or **Delete User**. Adding, saving changes, resetting and deleting each ask for a confirmation first. Deleting removes the account and signs the person out; past bookings keep the name they were made under.
- **Manage Access Level Permissions** (Admin tab): for each access level, tick which navigation sections it can open. Changes apply immediately. The Admin level always keeps Admin and Users and only the super admin can change it. This replaces the old per-user navigation sections.
- **Van maintenance:** drivers get a **Maintenance** tab to book time for oil changes, car wash, refuelling and so on. That time is blocked for special trips (they show in "Driver busy"), and admins see it in the calendar's day view and can cancel it.
