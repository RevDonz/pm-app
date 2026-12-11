// Command seedsearch fills a DEV database with a large project (items,
// comments, status history) to measure search latency. It refuses any
// database that is not localhost:55432 / pm, pm_e2e, test_* or pm_perf_*. It is not
// part of the api image (api/Dockerfile builds only ./cmd/api).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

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
	preset := flag.String("preset", "search", "search | fase3 (Board + Overview) | fase3-board (Board only)")
	scale := flag.Float64("scale", 1, "fase3 presets: 1 = the spec numbers")
	flag.Parse()
	set := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { set[f.Name] = true })
	keySet := set["project-key"]
	fase3 := *preset == "fase3" || *preset == "fase3-board"
	switch {
	case *preset != "search" && !fase3:
		return fmt.Errorf("unknown -preset %q (search, fase3, fase3-board)", *preset)
	case fase3 && (set["items"] || set["comments"]):
		return errors.New("-items and -comments only apply to -preset search")
	case !fase3 && set["scale"]:
		return errors.New("-scale only applies to the fase3 presets")
	}
	url := os.Getenv("DATABASE_URL")
	check := search.CheckSeedTarget
	if fase3 {
		check = search.CheckSeedTargetFase3
	}
	if err := check(url); err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, url)
	if err != nil {
		return err
	}
	defer pool.Close()
	if fase3 {
		prefix := "F3"
		if keySet {
			prefix = *key
		}
		parts := search.SeedParts{Board: true, Overview: *preset == "fase3"}
		start := time.Now()
		res, err := search.SeedFase3(ctx, pool, search.SeedFase3Options{Prefix: prefix, CreatorEmail: *creator, Now: start, Scale: *scale, Parts: parts})
		if err != nil {
			return err
		}
		fmt.Printf("board %s (%s)\n", res.BoardKey, res.Board)
		if parts.Overview {
			fmt.Printf("overview %sO1..%sO%d (O1 %s has the 12 cycles)\n", prefix, prefix, len(res.Projects)-1, res.Overview1)
		}
		fmt.Printf("%d projects, %d items, %d history rows (Overview), in %s\n",
			len(res.Projects), res.Items, res.History, time.Since(start).Round(time.Millisecond))
		return nil
	}
	id, err := search.Seed(ctx, pool, search.SeedOptions{ProjectKey: *key, Items: *items, Comments: *comments, CreatorEmail: *creator})
	if err != nil {
		return err
	}
	fmt.Printf("project %s (%s): %d items, %d comments\n", *key, id, *items, *comments)
	return nil
}
