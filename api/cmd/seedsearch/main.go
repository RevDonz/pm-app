// Command seedsearch fills a DEV database with a large project (items,
// comments, status history) to measure search latency. It refuses any
// database that is not localhost:55432 / pm, pm_e2e or test_*. It is not
// part of the api image (api/Dockerfile builds only ./cmd/api).
package main

import (
	"context"
	"flag"
	"fmt"
	"os"

	"pmapp/internal/db"
	"pmapp/internal/search"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "seedsearch:", err)
		os.Exit(1)
	}
}

func run() error {
	key := flag.String("project-key", "SRCH", "key of the new project")
	items := flag.Int("items", 10000, "work items")
	comments := flag.Int("comments", 30000, "comments")
	creator := flag.String("creator", "admin@e2e.test", "email of an existing user")
	flag.Parse()
	url := os.Getenv("DATABASE_URL")
	if err := search.CheckSeedTarget(url); err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, url)
	if err != nil {
		return err
	}
	defer pool.Close()
	id, err := search.Seed(ctx, pool, search.SeedOptions{ProjectKey: *key, Items: *items, Comments: *comments, CreatorEmail: *creator})
	if err != nil {
		return err
	}
	fmt.Printf("project %s (%s): %d items, %d comments\n", *key, id, *items, *comments)
	return nil
}
