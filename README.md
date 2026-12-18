# Satchel

A self-hosted game asset library. People browse it in a web UI, agents use it over MCP, and license and AI-training terms are part of the data model.

> **Status** → early development. Milestone 1 (import) is in progress, and there is no web UI or MCP endpoint yet.

## Documentation

- [Spec](docs/specs/satchel.md) → what Satchel does, with numbered acceptance criteria.
- [Rules](docs/RULES.md) → how changes are made in this repo.

## Development

Requires Node.js 24. The server runs TypeScript directly, so there is no build step.

```bash
npm ci
```

```bash
npm run check
```

## License

[Elastic License 2.0](LICENSE) → free to use, modify and self-host, commercially too. It may not be offered as a hosted service.
