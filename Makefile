.PHONY: test format diagrams release release-ts help

# Default target
help:
	@echo "Available commands:"
	@echo "  make test     - Run all tests with race detection and coverage"
	@echo "  make format   - Format code"
	@echo "  make diagrams - Regenerate the animated diagrams in docs/design.md (assets/diagrams/gen)"
	@echo "  make release  - Create and push a new release tag (usage: make release VERSION=v1.0.0)"
	@echo "  make release-ts - Check a TypeScript release; no tag, no push (usage: make release-ts VERSION=typescript/v0.1.0)"

# Run all tests with race detection and coverage
test:
	go test -race -coverprofile=coverage.txt -covermode=atomic -v ./...

# Format code
format:
	gofmt -w .

# Regenerate the animated diagrams in docs/design.md; each generator asserts the behaviour it draws
diagrams:
	cd assets/diagrams/gen && for g in gen_*.py; do python3 "$$g" || exit 1; done

# Create and push a new release tag
release:
ifndef VERSION
	$(error VERSION is required. Usage: make release VERSION=v1.0.0)
endif
	@echo "Creating tag $(VERSION)..."
	git tag -s $(VERSION) -m "Release $(VERSION)"
	git push origin $(VERSION)
	@echo "Tag $(VERSION) pushed. GitHub Actions will handle the rest."

# Check a TypeScript release: tag = typescript/v<typescript/package.json version>,
# go scripts, typecheck, build, Node + Bun tests. No tag, no push, no publish: the
# typescript-release workflow publishes on the pushed tag. Needs a clean tree.
release-ts: export VERSION := $(VERSION)
release-ts:
ifndef VERSION
	$(error VERSION is required. Usage: make release-ts VERSION=typescript/v0.1.0)
endif
	@case "$$VERSION" in \
		typescript/v[0-9]*.[0-9]*.[0-9]*) ;; \
		*) echo >&2 "VERSION must look like typescript/vX.Y.Z: $$VERSION"; exit 1 ;; \
	esac
	@git diff --quiet HEAD || { echo >&2 "uncommitted changes: commit first"; exit 1; }
	@have=$$(node -p "require('./typescript/package.json').version"); \
	if [ "$$VERSION" != "typescript/v$$have" ]; then \
		echo >&2 "VERSION $$VERSION does not match typescript/package.json $$have (want typescript/v$$have)"; exit 1; \
	fi
	go test -run TestDumpScripts -count=1 .
	cd typescript && npm run typecheck && npm run build && npm test
	@echo "Checked $$VERSION. Tag and push it by hand: git tag -s $$VERSION -m 'Release $$VERSION' && git push origin $$VERSION"
