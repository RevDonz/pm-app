package server_test

import (
	"go/ast"
	"go/parser"
	"go/scanner"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The token id given to pm_principal_project_ids decides whether a token's
// project boundary applies. It must come from exactly one place,
// access.TokenID(user) (nil only for a session): a NULL literal in SQL, or a
// sqlc param whose TokenID is set from anything else (or left out), would
// silently turn a token request into the owner's full view.
//
// SQL is checked in .sql query files (comments stripped) and in the string
// literals of Go files: every call's argument list is parsed with balanced
// parentheses and quotes, and its second argument, after removing outer
// parentheses, ::casts and CAST(… AS …), must not be NULL. Go is checked
// with go/parser: every composite literal (and var declaration, new()) of a
// dbq type that has a TokenID field must set TokenID: access.TokenID(…), and
// no code may assign .TokenID from anything else.

const principalFn = "pm_principal_project_ids"

// sqlCall is one call found in SQL text: its raw arguments.
type sqlCall struct{ args []string }

// sqlCalls finds every pm_principal_project_ids(...) call in sql (case
// insensitive) and splits its balanced argument list on top-level commas.
// A name not followed by "(" (a mention in prose) is not a call. An
// unbalanced list is reported with ok=false.
func sqlCalls(sql string) (calls []sqlCall, ok bool) {
	lower := strings.ToLower(sql)
	for i := 0; ; {
		j := strings.Index(lower[i:], principalFn)
		if j < 0 {
			return calls, true
		}
		k := i + j + len(principalFn)
		for k < len(sql) && strings.ContainsRune(" \t\r\n", rune(sql[k])) {
			k++
		}
		if k >= len(sql) || sql[k] != '(' {
			i = k
			continue
		}
		args, end, balanced := splitArgs(sql, k)
		if !balanced {
			return calls, false
		}
		calls = append(calls, sqlCall{args: args})
		i = end
	}
}

// splitArgs reads the parenthesised list opening at sql[open] and returns its
// top-level comma-separated arguments and the index after the closing ')'.
func splitArgs(sql string, open int) (args []string, end int, ok bool) {
	depth, start := 0, open+1
	var quote byte
	for i := open; i < len(sql); i++ {
		c := sql[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			quote = c
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return append(args, strings.TrimSpace(sql[start:i])), i + 1, true
			}
		case ',':
			if depth == 1 {
				args = append(args, strings.TrimSpace(sql[start:i]))
				start = i + 1
			}
		}
	}
	return nil, len(sql), false
}

var (
	trailingCast = regexp.MustCompile(`(?is)^(.*?)\s*::\s*[a-z_][a-z0-9_ ]*(\[\])*\s*$`)
	castCall     = regexp.MustCompile(`(?is)^cast\s*\((.*)\s+as\s+[a-z_][a-z0-9_ ]*(\[\])*\s*\)$`)
	blockComment = regexp.MustCompile(`(?s)/\*.*?\*/`)
)

// normaliseArg strips what cannot change a value's NULL-ness: outer
// parentheses, ::type casts and CAST(x AS type), repeatedly.
func normaliseArg(a string) string {
	for {
		before := a
		a = strings.TrimSpace(a)
		if m := trailingCast.FindStringSubmatch(a); m != nil {
			a = m[1]
		}
		if m := castCall.FindStringSubmatch(a); m != nil {
			a = m[1]
		}
		if strings.HasPrefix(a, "(") {
			if _, end, ok := splitArgs(a, 0); ok && end == len(a) {
				a = a[1 : len(a)-1]
			}
		}
		if a == before {
			return a
		}
	}
}

// sqlViolations reports NULL token arguments and malformed calls in sql.
func sqlViolations(name, sql string) []string {
	calls, ok := sqlCalls(sql)
	var out []string
	if !ok {
		out = append(out, name+": unbalanced "+principalFn+" call")
	}
	for _, c := range calls {
		switch {
		case len(c.args) != 2:
			out = append(out, name+": "+principalFn+" with "+strconv.Itoa(len(c.args))+" arguments")
		case strings.EqualFold(normaliseArg(c.args[1]), "NULL"):
			out = append(out, name+": "+principalFn+" called with a NULL token: "+c.args[1])
		}
	}
	return out
}

// stripSQLComments removes /* */ blocks and -- line comments (outside quotes).
func stripSQLComments(sql string) string {
	sql = blockComment.ReplaceAllString(sql, " ")
	var b strings.Builder
	for _, line := range strings.Split(sql, "\n") {
		var quote byte
		cut := len(line)
	scan:
		for i := 0; i < len(line); i++ {
			c := line[i]
			switch {
			case quote != 0:
				if c == quote {
					quote = 0
				}
			case c == '\'' || c == '"':
				quote = c
			case c == '-' && i+1 < len(line) && line[i+1] == '-':
				cut = i
				break scan
			}
		}
		b.WriteString(line[:cut])
		b.WriteByte('\n')
	}
	return b.String()
}

// goStringLiterals returns the values of every string literal in src (the
// SQL a Go file can carry); comments are not literals, so prose is ignored.
func goStringLiterals(src []byte) []string {
	var s scanner.Scanner
	fset := token.NewFileSet()
	s.Init(fset.AddFile("", fset.Base(), len(src)), src, nil, 0)
	var out []string
	for {
		_, tok, lit := s.Scan()
		if tok == token.EOF {
			return out
		}
		if tok == token.STRING {
			if v, err := strconv.Unquote(lit); err == nil {
				out = append(out, v)
			}
		}
	}
}

// inlineAllowlist: the only files whose inline SQL may call the function,
// and why. Search builds one statement planned with the actual values
// (QueryExecModeDescribeExec, so unused branches fold away), which sqlc
// cannot express. For these, inlinePrincipalArgs proves the token argument.
var inlineAllowlist = map[string]string{
	filepath.Join("search", "query.go"):  "search: one statement planned per call (DescribeExec)",
	filepath.Join("search", "lookup.go"): "key lookup, same read transaction as search",
	filepath.Join("search", "pages.go"):  "page hits of the same search (DescribeExec)",
}

var placeholder = regexp.MustCompile(`^\$([0-9]+)$`)

// inlineViolations refuses inline SQL (a Go string literal) that calls
// pm_principal_project_ids: such a query has no dbq Params, so the TokenID
// check could not see its token argument. Every caller goes through sqlc,
// except inlineAllowlist, where each call's token argument must be a $N
// placeholder that the file fills with access.TokenID(…) (inlinePrincipalArgs).
func inlineViolations(name string, src []byte) []string {
	var out []string
	for _, lit := range goStringLiterals(src) {
		calls, _ := sqlCalls(lit)
		if len(calls) == 0 {
			continue
		}
		if _, ok := inlineAllowlist[name]; !ok {
			out = append(out, name+": inline SQL calls "+principalFn+"; write it as a sqlc query")
			continue
		}
		for _, c := range calls {
			if len(c.args) != 2 {
				continue // sqlViolations reports it
			}
			m := placeholder.FindStringSubmatch(normaliseArg(c.args[1]))
			if m == nil {
				out = append(out, name+": "+principalFn+" token argument is not a $N placeholder: "+c.args[1])
				continue
			}
			n, _ := strconv.Atoi(m[1])
			if !inlinePrincipalArgs(src, n) {
				out = append(out, name+": no []any{…} argument list fills $"+m[1]+" with access.TokenID(…)")
			}
		}
	}
	return out
}

// inlinePrincipalArgs reports whether src builds a []any{…} argument list
// whose first element is a principal's .ID and whose n-th element ($n) is
// access.TokenID(…).
func inlinePrincipalArgs(src []byte, n int) bool {
	return len(principalArgBuilders(src, n)) > 0
}

// principalArgBuilders names the functions declared in src whose body builds
// a []any{p.ID, …, access.TokenID(p) at $n} list, with p one of the
// function's own parameters (the same principal on both sides): the only
// argument builders allowed for the file's principal SQL. A method is named
// ".name", a plain function "name", so a call is matched to the kind of
// declaration it can resolve to.
func principalArgBuilders(src []byte, n int) []string {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "", src, 0)
	if err != nil {
		return nil
	}
	var builders []string
	for _, d := range f.Decls {
		fd, ok := d.(*ast.FuncDecl)
		if !ok || fd.Body == nil || !buildsPrincipalArgs(f, fd, n) {
			continue
		}
		name := fd.Name.Name
		if fd.Recv != nil {
			name = "." + name
		}
		builders = append(builders, name)
	}
	return builders
}

func buildsPrincipalArgs(f *ast.File, fd *ast.FuncDecl, n int) bool {
	params := map[string]bool{}
	for _, fl := range fd.Type.Params.List {
		for _, id := range fl.Names {
			params[id.Name] = true
		}
	}
	accessName := ""
	for _, imp := range f.Imports {
		if path, _ := strconv.Unquote(imp.Path.Value); path == "pmapp/internal/access" {
			accessName = "access"
			if imp.Name != nil {
				accessName = imp.Name.Name
			}
		}
	}
	found := false
	ast.Inspect(fd.Body, func(node ast.Node) bool {
		lit, ok := node.(*ast.CompositeLit)
		if !ok || found || len(lit.Elts) < n {
			return !found
		}
		at, ok := lit.Type.(*ast.ArrayType)
		if !ok {
			return true
		}
		if it, ok := at.Elt.(*ast.InterfaceType); !ok || len(it.Methods.List) != 0 {
			if id, ok := at.Elt.(*ast.Ident); !ok || id.Name != "any" {
				return true
			}
		}
		first, ok := lit.Elts[0].(*ast.SelectorExpr)
		if !ok || first.Sel.Name != "ID" {
			return true
		}
		principal, ok := first.X.(*ast.Ident)
		if !ok || !params[principal.Name] {
			return true
		}
		call, ok := lit.Elts[n-1].(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		arg, ok := call.Args[0].(*ast.Ident)
		if id, ok2 := sel.X.(*ast.Ident); ok && ok2 && accessName != "" && id.Name == accessName && sel.Sel.Name == "TokenID" &&
			arg.Name == principal.Name {
			found = true
		}
		return !found
	})
	return found
}

// goViolations parses one Go file and reports principal dbq params (types in
// tokenTypes) whose TokenID does not come from access.TokenID(…) — set from
// anything else, left out, positional, zero-valued, new()'d — and, in a file
// that uses such a type, assignments to .TokenID from anything else.
func goViolations(name string, src []byte, tokenTypes map[string]bool) []string {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, name, src, 0)
	if err != nil {
		return []string{name + ": " + err.Error()}
	}
	dbqName, accessName := "", ""
	for _, imp := range f.Imports {
		path, _ := strconv.Unquote(imp.Path.Value)
		local := filepath.Base(path)
		if imp.Name != nil {
			local = imp.Name.Name
		}
		switch path {
		case "pmapp/internal/db/dbq":
			dbqName = local
		case "pmapp/internal/access":
			accessName = local
		}
	}
	var out []string
	report := func(n ast.Node, msg string) {
		out = append(out, fset.Position(n.Pos()).String()+": "+msg)
	}
	isTokenType := func(e ast.Expr) bool {
		if st, ok := e.(*ast.StarExpr); ok {
			e = st.X
		}
		sel, ok := e.(*ast.SelectorExpr)
		if !ok || dbqName == "" {
			return false
		}
		id, ok := sel.X.(*ast.Ident)
		return ok && id.Name == dbqName && tokenTypes[sel.Sel.Name]
	}
	isAccessTokenID := func(e ast.Expr) bool {
		call, ok := e.(*ast.CallExpr)
		if !ok || accessName == "" {
			return false
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		id, ok := sel.X.(*ast.Ident)
		return ok && id.Name == accessName && sel.Sel.Name == "TokenID"
	}
	// .TokenID assignments are checked in files that use a principal params
	// type (without go/types the receiver's type is unknown; other structs
	// with a TokenID field, such as the token-project rows, live elsewhere).
	usesTokenType := false
	ast.Inspect(f, func(n ast.Node) bool {
		if e, ok := n.(ast.Expr); ok && isTokenType(e) {
			usesTokenType = true
		}
		return !usesTokenType
	})
	checkLit := func(lit *ast.CompositeLit) {
		for _, el := range lit.Elts {
			kv, ok := el.(*ast.KeyValueExpr)
			if !ok {
				report(lit, "positional dbq params literal with a TokenID field")
				return
			}
			if k, ok := kv.Key.(*ast.Ident); ok && k.Name == "TokenID" {
				if !isAccessTokenID(kv.Value) {
					report(kv, "TokenID set from something other than access.TokenID(user)")
				}
				return
			}
		}
		report(lit, "dbq params literal without TokenID (a nil token id would be a session)")
	}
	ast.Inspect(f, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.CompositeLit:
			if isTokenType(n.Type) {
				checkLit(n)
			}
			var elem ast.Expr // []dbq.X{{…}} / map[k]dbq.X{k: {…}}: elided element types
			switch t := n.Type.(type) {
			case *ast.ArrayType:
				elem = t.Elt
			case *ast.MapType:
				elem = t.Value
			}
			if elem != nil && isTokenType(elem) {
				for _, el := range n.Elts {
					if kv, ok := el.(*ast.KeyValueExpr); ok {
						el = kv.Value
					}
					if u, ok := el.(*ast.UnaryExpr); ok {
						el = u.X
					}
					if inner, ok := el.(*ast.CompositeLit); ok && inner.Type == nil {
						checkLit(inner)
					}
				}
			}
		case *ast.ValueSpec:
			if n.Type != nil && isTokenType(n.Type) && len(n.Values) == 0 {
				report(n, "zero-value dbq params with a TokenID field")
			}
		case *ast.CallExpr:
			if id, ok := n.Fun.(*ast.Ident); ok && id.Name == "new" && len(n.Args) == 1 && isTokenType(n.Args[0]) {
				report(n, "new() of dbq params with a TokenID field")
			}
			if isTokenType(n.Fun) { // dbq.XParams(other): a conversion copies an unchecked TokenID
				report(n, "conversion to dbq params with a TokenID field")
			}
		case *ast.AssignStmt:
			for i, lhs := range n.Lhs {
				sel, ok := lhs.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "TokenID" || !usesTokenType {
					continue
				}
				if len(n.Rhs) != len(n.Lhs) || !isAccessTokenID(n.Rhs[i]) {
					report(n, ".TokenID assigned from something other than access.TokenID(user)")
				}
			}
		}
		return true
	})
	return out
}

var sqlcQueryName = regexp.MustCompile(`--\s*name:\s*(\w+)`)

// principalSQLConsts are the consts of a package whose value carries a
// pm_principal_project_ids call: directly in a string literal, or by
// referring to such a const (searchSQL concatenates visibleFrom).
func principalSQLConsts(files []*ast.File) map[string]bool {
	values := map[string]ast.Expr{}
	for _, f := range files {
		ast.Inspect(f, func(n ast.Node) bool {
			if vs, ok := n.(*ast.ValueSpec); ok {
				for i, name := range vs.Names {
					if i < len(vs.Values) {
						values[name.Name] = vs.Values[i]
					}
				}
			}
			return true
		})
	}
	out := map[string]bool{}
	for changed := true; changed; {
		changed = false
		for name, v := range values {
			if out[name] {
				continue
			}
			ast.Inspect(v, func(n ast.Node) bool {
				switch n := n.(type) {
				case *ast.BasicLit:
					if lit, err := strconv.Unquote(n.Value); err == nil && n.Kind == token.STRING {
						if calls, _ := sqlCalls(lit); len(calls) > 0 {
							out[name] = true
						}
					}
				case *ast.Ident:
					if out[n.Name] {
						out[name] = true
					}
				}
				return !out[name]
			})
			changed = changed || out[name]
		}
	}
	return out
}

// isBuilderCall reports whether e calls one of the package's own builders:
// name(…) for a package-level function, or v.name(…) for a method, where v
// is not an imported package (pkg.name(…) would be another package's code).
// Without go/types this resolves by declaration kind and scope, not by
// object; the builders are the package's own declarations.
func isBuilderCall(e ast.Expr, builders map[string]bool, imports map[string]bool) bool {
	call, ok := e.(*ast.CallExpr)
	if !ok {
		return false
	}
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		return builders[fn.Name]
	case *ast.SelectorExpr:
		x, ok := fn.X.(*ast.Ident)
		return builders["."+fn.Sel.Name] && (!ok || !imports[x.Name])
	}
	return false
}

// inlineCallSiteViolations parses the non-test Go files of an allowlisted
// package and checks every call that passes a principal SQL const: its
// arguments after the SQL must be exactly builder(…)... or
// append([]any{options…}, builder(…)...)..., with builder one of the
// principal argument builders. Anything else could bind another token id.
func inlineCallSiteViolations(dir string, srcs map[string][]byte, builders map[string]bool) []string {
	fset := token.NewFileSet()
	var files []*ast.File
	names := map[*ast.File]string{}
	for name, src := range srcs {
		f, err := parser.ParseFile(fset, name, src, 0)
		if err != nil {
			return []string{dir + ": " + err.Error()}
		}
		files = append(files, f)
		names[f] = name
	}
	consts := principalSQLConsts(files)
	var out []string
	for _, f := range files {
		imports := map[string]bool{}
		for _, imp := range f.Imports {
			path, _ := strconv.Unquote(imp.Path.Value)
			local := filepath.Base(path)
			if imp.Name != nil {
				local = imp.Name.Name
			}
			imports[local] = true
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			for i, a := range call.Args {
				id, ok := a.(*ast.Ident)
				if !ok || !consts[id.Name] {
					continue
				}
				rest := call.Args[i+1:]
				okArgs := len(rest) == 1 && call.Ellipsis.IsValid()
				if okArgs && !isBuilderCall(rest[0], builders, imports) {
					okArgs = false
					if app, ok := rest[0].(*ast.CallExpr); ok && app.Ellipsis.IsValid() && len(app.Args) == 2 {
						if fn, ok := app.Fun.(*ast.Ident); ok && fn.Name == "append" && isBuilderCall(app.Args[1], builders, imports) {
							okArgs = true
						}
					}
				}
				if !okArgs {
					out = append(out, fset.Position(call.Pos()).String()+": "+id.Name+" must be run with its principal argument builder")
				}
			}
			return true
		})
	}
	return out
}

// dbqPrincipalParams finds, in the generated dbq code, the Params structs of
// the queries whose SQL calls pm_principal_project_ids. Each must have a
// TokenID field (the sqlc param must be named token_id); a query that does
// not is reported in missing. Other dbq types with a TokenID field (the
// api_token_projects row, token management params) are not principal params
// and are not restricted.
func dbqPrincipalParams(t *testing.T, dir string) (types map[string]bool, missing []string) {
	t.Helper()
	fset := token.NewFileSet()
	withTokenID := map[string]bool{}
	var queries []string
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, filepath.Join(dir, e.Name()), nil, 0)
		require.NoError(t, err)
		ast.Inspect(f, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.TypeSpec:
				if st, ok := n.Type.(*ast.StructType); ok {
					for _, fld := range st.Fields.List {
						for _, id := range fld.Names {
							if id.Name == "TokenID" {
								withTokenID[n.Name.Name] = true
							}
						}
					}
				}
				return false
			case *ast.ValueSpec:
				for _, v := range n.Values {
					lit, ok := v.(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING {
						continue
					}
					sql, err := strconv.Unquote(lit.Value)
					if err != nil || !strings.Contains(strings.ToLower(sql), principalFn) {
						continue
					}
					if m := sqlcQueryName.FindStringSubmatch(sql); m != nil {
						queries = append(queries, m[1])
					}
				}
			}
			return true
		})
	}
	types = map[string]bool{}
	for _, q := range queries {
		if withTokenID[q+"Params"] {
			types[q+"Params"] = true
		} else {
			missing = append(missing, "dbq query "+q+" calls "+principalFn+" but has no TokenID param (name it token_id)")
		}
	}
	return types, missing
}

func TestPrincipalScannerBites(t *testing.T) {
	for _, good := range []string{
		`SELECT 1 FROM pm_principal_project_ids($1, $2)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(user_id), sqlc.narg(token_id)::uuid)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(user_id)::uuid, CAST(sqlc.narg(token_id) AS uuid))`,
		`WHERE p.id IN (SELECT v.project_id FROM PM_PRINCIPAL_PROJECT_IDS ( $1 , ($2)::uuid ) v)`,
	} {
		calls, ok := sqlCalls(good)
		require.True(t, ok, good)
		require.Len(t, calls, 1, "exactly one call parsed: %s", good)
		assert.Len(t, calls[0].args, 2, good)
		assert.Empty(t, sqlViolations("x.sql", good), good)
	}
	for _, bad := range []string{
		`SELECT 1 FROM pm_principal_project_ids($1, NULL)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(x)::uuid, NULL)`,
		`SELECT 1 FROM pm_principal_project_ids(sqlc.arg(user_id), null::uuid)`,
		`SELECT 1 FROM pm_principal_project_ids($1, CAST(NULL AS uuid))`,
		`SELECT 1 FROM pm_principal_project_ids($1, (NULL)::uuid)`,
		`SELECT 1 FROM pm_principal_project_ids($1, ((CAST((NULL) AS uuid))))`,
		"SELECT 1 FROM pm_principal_project_ids(\n\t$1,\n\tNULL :: uuid\n)",
		`SELECT 1 FROM pm_principal_project_ids($1)`,
		`SELECT 1 FROM pm_principal_project_ids($1, $2, $3)`,
		`SELECT 1 FROM pm_principal_project_ids($1, $2`,
	} {
		assert.NotEmpty(t, sqlViolations("x.sql", bad), bad)
	}
	// SQL inside Go string literals is found; Go comments are prose.
	src := []byte("package x\n// pm_principal_project_ids(uuid, uuid) is documented here\nconst q = `SELECT 1 FROM pm_principal_project_ids($1, NULL)`\n")
	var got []string
	for _, lit := range goStringLiterals(src) {
		got = append(got, sqlViolations("x.go", lit)...)
	}
	assert.Len(t, got, 1)
	// Any inline SQL that calls the function is refused: it would bypass the
	// dbq Params check, even with a correct-looking token argument.
	inline := []byte("package x\n// pm_principal_project_ids(a, b) in prose is fine\nconst q = `SELECT 1 FROM pm_principal_project_ids($1, $2)`\n")
	assert.Len(t, inlineViolations("x.go", inline), 1)
	assert.Empty(t, inlineViolations("x.go", []byte("package x\nconst q = `SELECT 1 FROM pm_visible_project_ids($1)`\n")))
	// The allowlisted search files must fill the token placeholder from access.TokenID.
	lookup := filepath.Join("search", "lookup.go")
	pkg := "package search\nimport \"pmapp/internal/access\"\nconst q = `SELECT 1 FROM pm_principal_project_ids($1::uuid, $3::uuid)`\n"
	assert.Empty(t, inlineViolations(lookup, []byte(pkg+"func a(u U) []any { return []any{u.ID, 1, access.TokenID(u)} }\n")))
	for _, bad := range []string{
		"func a(u U) []any { return []any{u.ID, 1, nil} }\n",
		"func a(u U) []any { return []any{u.ID, access.TokenID(u), 1} }\n", // wrong position
		"func a(u U) []any { return []any{u.ID, 1} }\n",
		"",
	} {
		assert.NotEmpty(t, inlineViolations(lookup, []byte(pkg+bad)), bad)
	}
	nullTok := "package search\nconst q = `SELECT 1 FROM pm_principal_project_ids($1::uuid, NULL)`\n"
	assert.NotEmpty(t, inlineViolations(lookup, []byte(nullTok)), "a NULL token is not a placeholder")

	// Every call running the SQL must use the builder.
	pkgSrc := "package search\nimport \"pmapp/internal/access\"\n" +
		"const from = `JOIN pm_principal_project_ids($1::uuid, $3::uuid) v`\n" +
		"const searchSQL = `SELECT 1 FROM w` + from\n" +
		"const lookupSQL = `SELECT 1 FROM pm_principal_project_ids($1::uuid, $2::uuid)`\n" +
		"func lookupArgs(u U) []any { return []any{u.ID, access.TokenID(u)} }\n" +
		"func (p params) args(u U) []any { return []any{u.ID, 1, access.TokenID(u)} }\n"
	builders := map[string]bool{}
	for _, n := range []int{2, 3} {
		for _, b := range principalArgBuilders([]byte(pkgSrc), n) {
			builders[b] = true
		}
	}
	assert.Equal(t, map[string]bool{"lookupArgs": true, ".args": true}, builders)
	// The ID and the token id must come from the same parameter.
	for _, bad := range []string{
		"func lookupArgs(u, v U) []any { return []any{v.ID, access.TokenID(u)} }\n",
		"func lookupArgs(u U) []any { return []any{other.ID, access.TokenID(u)} }\n",
		"func lookupArgs(u U) []any { return []any{u.ID, access.TokenID(other)} }\n",
	} {
		src := "package search\nimport \"pmapp/internal/access\"\n" + bad
		assert.Empty(t, principalArgBuilders([]byte(src), 2), bad)
	}
	check := func(body string) []string {
		return inlineCallSiteViolations("search", map[string][]byte{
			"q.go": []byte(pkgSrc),
			"h.go": []byte("package search\nimport \"example.com/fake\"\nvar _ = fake.X\nfunc h() {\n" + body + "\n}\n"),
		}, builders)
	}
	for _, good := range []string{
		"tx.QueryRow(ctx, lookupSQL, lookupArgs(u)...)",
		"tx.Query(ctx, searchSQL, append([]any{mode}, p.args(u)...)...)",
		"tx.Query(ctx, searchSQL, p.args(u)...)",
	} {
		assert.Empty(t, check(good), good)
	}
	for _, bad := range []string{
		"tx.QueryRow(ctx, lookupSQL, u.ID, nil)",
		"tx.QueryRow(ctx, lookupSQL, other(u)...)",
		"tx.Query(ctx, searchSQL, append([]any{mode}, other(u)...)...)",
		"tx.Query(ctx, searchSQL, append(p.args(u), nil)...)",
		"tx.Query(ctx, from, u.ID, 1, nil)",
		"tx.QueryRow(ctx, lookupSQL, other.lookupArgs(u)...)", // a method call cannot reach the plain function
		"tx.QueryRow(ctx, lookupSQL, fake.args(u)...)",        // fake is an imported package
		"tx.Query(ctx, searchSQL, args(u)...)",                // args is a method, not a package function
	} {
		assert.NotEmpty(t, check(bad), bad)
	}
	assert.Contains(t, stripSQLComments("-- pm_principal_project_ids($1, NULL)\nSELECT '--x'"), "SELECT '--x'")
	assert.NotContains(t, stripSQLComments("-- pm_principal_project_ids($1, NULL)\nSELECT 1"), "NULL")

	types := map[string]bool{"ListXParams": true}
	head := "package x\nimport (\n\t\"pmapp/internal/access\"\n\t\"pmapp/internal/db/dbq\"\n)\nfunc f(u any) {\n"
	for _, bad := range []string{
		`_ = dbq.ListXParams{UserID: u.ID, TokenID: nil}`,
		`_ = dbq.ListXParams{UserID: u.ID}`,
		`_ = &dbq.ListXParams{TokenID: &id}`,
		`_ = dbq.ListXParams{u.ID, nil}`,
		"p := dbq.ListXParams{UserID: u.ID, TokenID: access.TokenID(u)}\n\tp.TokenID = nil",
		`var p dbq.ListXParams; _ = p`,
		`_ = new(dbq.ListXParams)`,
		`_ = []dbq.ListXParams{{UserID: u.ID}}`,
		`_ = dbq.ListXParams(other)`,
	} {
		assert.NotEmpty(t, goViolations("x.go", []byte(head+"\t"+bad+"\n}\n"), types), bad)
	}
	for _, good := range []string{
		`_ = dbq.ListXParams{UserID: u.ID, TokenID: access.TokenID(u)}`,
		`_ = []dbq.ListXParams{{UserID: u.ID, TokenID: access.TokenID(u)}}`,
		`_ = dbq.OtherParams{UserID: u.ID}`,
	} {
		assert.Empty(t, goViolations("x.go", []byte(head+"\t"+good+"\n}\n"), types), good)
	}
	// .TokenID assignments outside files using principal params are not restricted
	other := "package x\nimport \"pmapp/internal/db/dbq\"\nfunc f() { var p dbq.InsertCParams; p.TokenID = 1; _ = p }\n"
	assert.Empty(t, goViolations("x.go", []byte(other), types))
	// an aliased import is followed
	aliased := "package x\nimport (\n\tq \"pmapp/internal/db/dbq\"\n)\nfunc f() { _ = q.ListXParams{} }\n"
	assert.NotEmpty(t, goViolations("x.go", []byte(aliased), types))
	// The dbq parser restricts exactly the params of principal queries.
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "q.go"), []byte("package dbq\n"+
		"const listA = `-- name: ListA :many\nSELECT 1 FROM pm_principal_project_ids($1, $2)`\n"+
		"type ListAParams struct{ UserID int; TokenID *int }\n"+
		"const listB = `-- name: ListB :many\nSELECT 1 FROM pm_principal_project_ids($1, $2)`\n"+
		"type ListBParams struct{ UserID int; Column2 *int }\n"+
		"const insertC = `-- name: InsertC :exec\nINSERT INTO api_token_projects VALUES ($1, $2)`\n"+
		"type InsertCParams struct{ TokenID int; ProjectID int }\n"+
		"type ApiTokenProject struct{ TokenID int; ProjectID int }\n"), 0o600))
	params, missing := dbqPrincipalParams(t, dir)
	assert.Equal(t, map[string]bool{"ListAParams": true}, params)
	require.Len(t, missing, 1)
	assert.Contains(t, missing[0], "ListB")
}

// TestPrincipalTokenIDOnlyFromAccess scans the api's own code: SQL query
// files and non-test Go files. Go code may not call the function in inline
// SQL, except the files of inlineAllowlist, whose call sites must use their
// principal argument builder. Tests may pass NULL on purpose (the session
// form); the function's definition lives in a migration; package access and
// the generated dbq code are the source.
func TestPrincipalTokenIDOnlyFromAccess(t *testing.T) {
	root, err := filepath.Abs("..") // api/internal
	require.NoError(t, err)
	tokenTypes, missing := dbqPrincipalParams(t, filepath.Join(root, "db", "dbq"))
	t.Logf("dbq principal params: %v", sortedKeys(tokenTypes))
	assert.Empty(t, missing)
	skipDirs := map[string]bool{
		filepath.Join(root, "db", "migrations"): true,
		filepath.Join(root, "db", "dbq"):        true,
		filepath.Join(root, "access"):           true,
		filepath.Join(root, "testutil"):         true,
	}
	scanned := 0
	var violations []string
	require.NoError(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipDirs[path] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		switch {
		case strings.HasSuffix(path, "_test.go"):
			return nil
		case strings.HasSuffix(path, ".sql"):
			b, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			scanned++
			violations = append(violations, sqlViolations(rel, stripSQLComments(string(b)))...)
		case strings.HasSuffix(path, ".go"):
			b, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			scanned++
			for _, lit := range goStringLiterals(b) {
				violations = append(violations, sqlViolations(rel, lit)...)
			}
			violations = append(violations, inlineViolations(rel, b)...)
			violations = append(violations, goViolations(rel, b, tokenTypes)...)
		}
		return nil
	}))
	// Call sites of the allowlisted inline SQL, per package.
	dirs := map[string]bool{}
	for f := range inlineAllowlist {
		dirs[filepath.Dir(f)] = true
	}
	for dir := range dirs {
		srcs := map[string][]byte{}
		builders := map[string]bool{}
		entries, err := os.ReadDir(filepath.Join(root, dir))
		require.NoError(t, err)
		for _, e := range entries {
			if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
				continue
			}
			rel := filepath.Join(dir, e.Name())
			b, err := os.ReadFile(filepath.Join(root, rel))
			require.NoError(t, err)
			srcs[rel] = b
			if _, ok := inlineAllowlist[rel]; !ok {
				continue
			}
			for _, lit := range goStringLiterals(b) {
				calls, _ := sqlCalls(lit)
				for _, c := range calls {
					if len(c.args) != 2 {
						continue
					}
					if m := placeholder.FindStringSubmatch(normaliseArg(c.args[1])); m != nil {
						n, _ := strconv.Atoi(m[1])
						for _, name := range principalArgBuilders(b, n) {
							builders[name] = true
						}
					}
				}
			}
		}
		require.NotEmpty(t, builders, "%s: principal argument builders found", dir)
		t.Logf("%s principal argument builders: %v", dir, sortedKeys(builders))
		violations = append(violations, inlineCallSiteViolations(dir, srcs, builders)...)
	}
	assert.Greater(t, scanned, 100)
	assert.Empty(t, violations)
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
