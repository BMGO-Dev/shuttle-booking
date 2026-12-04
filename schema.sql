CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,   -- no personal email is stored
  password_hash TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',   -- the client this employee works with; prefilled on shuttle bookings
  role TEXT NOT NULL DEFAULT 'so' CHECK (role IN ('so','internal','driver','admin')),  -- user level
  disabled INTEGER NOT NULL DEFAULT 0,    -- 1 = an admin disabled the account (cannot sign in; sessions end)
  deleted INTEGER NOT NULL DEFAULT 0,     -- 1 = removed by an admin (hidden everywhere; past bookings keep the name)
  must_change INTEGER NOT NULL DEFAULT 0, -- 1 after an admin resets the password: the user must set a new one before doing anything else
  is_super INTEGER NOT NULL DEFAULT 0,   -- the default admin: the only account that can change user levels
  sections TEXT,                 -- JSON list of navigation sections; NULL = defaults for the level
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  duration_min INTEGER NOT NULL CHECK (duration_min > 0),
  UNIQUE (origin, destination)
);
CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  departs_at TEXT NOT NULL,             -- ISO-8601 UTC
  capacity INTEGER NOT NULL CHECK (capacity > 0),   -- seats per van
  drivers INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_trips_departs ON trips(departs_at);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  trip_id INTEGER NOT NULL REFERENCES trips(id),
  seats INTEGER NOT NULL DEFAULT 1,
  passenger_name TEXT NOT NULL,
  client_name TEXT NOT NULL,
  employee_type TEXT NOT NULL DEFAULT 'SO' CHECK (employee_type IN ('SO','Internal')),
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled','done')),
  boarded_at TEXT,                      -- set when the passenger scans the van QR (or the driver boards them)
  cancel_reason TEXT,                   -- why the reservation was cancelled
  boarded_van TEXT,                     -- VAN-1, VAN-2 or Driver
  overridden INTEGER NOT NULL DEFAULT 0, -- 1 = booked by an admin override
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_trip ON bookings(trip_id, status);
CREATE TABLE IF NOT EXISTS errands (    -- Special Trips: the morning driver, 4:00 AM to 2:00 PM
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  errand_type TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT,                         -- unknown at booking; set when marked Done
  requester_name TEXT NOT NULL,
  client_name TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  people TEXT NOT NULL DEFAULT '[]',          -- JSON list of the people on the trip: [{id, name}]
  cancel_reason TEXT,                       -- why the special trip was cancelled
  driver_id INTEGER REFERENCES users(id),   -- the driver (a user at Driver level) chosen for this trip
  booked_by INTEGER REFERENCES users(id),  -- the admin who booked it for this employee (NULL = self-booked); the booker can also mark it Done
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled','done')),
  overridden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_errands_time ON errands(starts_at, ends_at);

CREATE TABLE IF NOT EXISTS special_titles (   -- titles for Special Trips, shared by everyone with access; admins can edit or delete them
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (      -- one row per sign-in; the token itself is never stored, only its hash
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,                -- moves forward while the user is active; passed = signed out for inactivity
  ended_at TEXT,
  ended_reason TEXT                        -- logout, replaced, password, disabled, expired
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS level_sections ( -- which navigation sections each access level can open (set by admins)
  role TEXT PRIMARY KEY,
  sections TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS maintenance (    -- van maintenance time booked by a driver (oil change, car wash, refuel ...)
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  driver_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  van TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  cancel_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_maint_time ON maintenance(driver_id, starts_at);
