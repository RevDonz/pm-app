// Command seedsearch fills a DEV database with a large project (items,
// comments, status history) to measure search latency, and with -pages also
// with pages and 30 days of collab saves. It refuses any
// database that is not localhost:55432 / pm, pm_e2e, test_* or pm_perf_*, and pm
// too for the fase3 presets and -pages. It is not
// part of the api image (api/Dockerfile builds only ./cmd/api).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/pages"
	"pmapp/internal/search"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "seedsearch:", err)
		os.Exit(1)
	}
}

// pagesShape is the pages seed's editing history (zero: the 30 days of the
// spec); the test shortens it.
var pagesShape pages.SeedOptions

func run(args []string) error {
	flags := flag.NewFlagSet("seedsearch", flag.ExitOnError)
	key := flags.String("project-key", "SRCH", "key of the new project")
	items := flags.Int("items", 10000, "work items")
	comments := flags.Int("comments", 30000, "comments")
	creator := flags.String("creator", "admin@e2e.test", "email of an existing user")
	preset := flags.String("preset", "search", "search | fase3 (Board + Overview) | fase3-board (Board only)")
	scale := flags.Float64("scale", 1, "fase3 presets: 1 = the spec numbers")
	nPages := flags.Int("pages", 0, "also seed this many pages (5 MiB of text in all, 30 days of saves on five of them) into the -project-key project (fase3 presets: their Board); when that project exists already and no items are asked for, only the pages are written")
	_ = flags.Parse(args) // ExitOnError
	set := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { set[f.Name] = true })
	keySet := set["project-key"]
	fase3 := *preset == "fase3" || *preset == "fase3-board"
	switch {
	case *preset != "search" && !fase3:
		return fmt.Errorf("unknown -preset %q (search, fase3, fase3-board)", *preset)
	case fase3 && (set["items"] || set["comments"]):
		return errors.New("-items and -comments only apply to -preset search")
	case !fase3 && set["scale"]:
		return errors.New("-scale only applies to the fase3 presets")
	case *nPages < 0 || *nPages > pages.MaxPagesPerProject:
		return fmt.Errorf("-pages must be 0 to %d", pages.MaxPagesPerProject)
	}
	url := os.Getenv("DATABASE_URL")
	check := search.CheckSeedTarget
	if fase3 || *nPages > 0 { // too much for the shared dev database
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
	if *nPages > 0 && !set["preset"] && !set["items"] && !set["comments"] {
		var id uuid.UUID
		err := pool.QueryRow(ctx, `SELECT id FROM projects WHERE key = $1`, *key).Scan(&id)
		if err == nil {
			return seedPages(ctx, pool, id, *key, *nPages)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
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
		return seedPages(ctx, pool, res.Board, res.BoardKey, *nPages)
	}
	id, err := search.Seed(ctx, pool, search.SeedOptions{ProjectKey: *key, Items: *items, Comments: *comments, CreatorEmail: *creator})
	if err != nil {
		return err
	}
	fmt.Printf("project %s (%s): %d items, %d comments\n", *key, id, *items, *comments)
	return seedPages(ctx, pool, id, *key, *nPages)
}

// seedPages adds n pages to the project (none for 0).
func seedPages(ctx context.Context, pool *pgxpool.Pool, project uuid.UUID, key string, n int) error {
	if n == 0 {
		return nil
	}
	start := time.Now()
	o := pagesShape
	o.ProjectID, o.Pages, o.BusyPages, o.TextBytes = project, n, min(5, n), min(5<<20, n*(64<<10))
	rep, err := pages.Seed(ctx, pool, o)
	if err != nil {
		return err
	}
	fmt.Printf("project %s: %d pages, %d saves, %d page.updated, page_revisions %d KiB, WAL %d MiB, in %s\n",
		key, n, rep.Saves, rep.Events, rep.RevisionsBytes>>10, rep.WALBytes>>20, time.Since(start).Round(time.Second))
	return nil
}
