# TSLangGraph

This project is a small LangGraph version of the TypeScript workflow example. It keeps the same content-production flow:

- SEO research
- article drafting
- reviewer gate
- revision loop
- publication

It intentionally stays lightweight and does not yet include PostgreSQL metrics storage.

## Setup

```bash
npm install
```

Then fill in the values in your .env file and run:

```bash
npm run demo -- "AI sales agents for SMBs"
```

## Flow

```text
research -> writer -> review -> (approved ? publisher : writer or stop)
```

The graph keeps explicit state and a strict retry gate so the flow is inspectable and easy to extend later.
