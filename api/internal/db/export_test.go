package db

import "io/fs"

// MigrationsFSForTest exposes the embedded migrations to external tests.
func MigrationsFSForTest() fs.FS { return migrationsFS }
