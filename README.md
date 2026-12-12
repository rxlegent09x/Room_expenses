# Room Expenses

Server-side rendered Node.js app (Express + EJS) with MongoDB for splitting room expenses and a mini bank.

## Run

```bash
npm install
# MongoDB must be running (default mongodb://127.0.0.1:27017)
npm start
```

Open http://localhost:3000. On first start the database `room_expenses` is seeded from the sheet.

Env vars: `MONGO_URI`, `DB_NAME`, `PORT`.

## Pages

- **Balance**: members, balances, debits and credits, deposit/withdraw, period, add member
- **Item List**: one row per day. Add items + total, pick contributors, it splits equally and debits each balance. Undo reverses it.
- **History**: ledger of every credit and debit with running balance
- **Settlement**: what each member gets back at the end; Pay out records a withdrawal

## Collections

`members`, `items`, `history`, `meta`
