# Marathon registration

Frontend: HTML, CSS, JavaScript. Backend: Google Apps Script (JavaScript). Registrations go to a private Google Sheet.

The repository is grouped into [`backend/Code.gs`](./backend/Code.gs) and [`frontend/Index.html`](./frontend/Index.html). Apps Script itself keeps files flat, so copy these two files into its `Code.gs` and `Index` files.

## Preview in Codespaces

Run `node apps-script/preview.js` in the terminal. In VS Code, open **Ports** and open port **4173**. The preview does not save registrations or take payments.

## Deploy

1. Create a Google Sheet. Choose **Extensions → Apps Script**.
2. Paste `backend/Code.gs` into `Code.gs`; create an HTML file named `Index` and paste `frontend/Index.html`.
3. Run `setup()` and approve access.
4. In **Project Settings → Script Properties**, add `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Never put the Key Secret in code. Fee defaults to **₹100**; optionally set `MARATHON_AMOUNT_PAISE` (`10000` = ₹100).
5. Run `authorizeRazorpayConnection()` and approve access.
6. Deploy as a **Web app**, running as **Me**, accessible to **Anyone**. Test with Razorpay test keys first.

Only verified, captured payments become `Paid`. No webhook is configured; reconcile in Razorpay if someone pays but closes the page before verification completes.
