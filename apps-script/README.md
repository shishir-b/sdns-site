# Marathon registration

Frontend: HTML, CSS, JavaScript. Backend: Google Apps Script (JavaScript). Registrations go to a private Google Sheet.

The repository is grouped into [`backend/Code.gs`](./backend/Code.gs) and [`frontend/Index.html`](./frontend/Index.html). Apps Script itself keeps files flat, so copy these two files into its `Code.gs` and `Index` files.

## Preview in Codespaces

Run `node apps-script/preview.js` in the terminal. In VS Code, open **Ports** and open port **4173**. The preview does not save registrations or take payments.

## Set up and deploy

1. In your current Apps Script project, paste `backend/Code.gs` into `Code.gs`; create an HTML file named `Index` and paste `frontend/Index.html`. You do not need to open Apps Script from the Sheet.
2. Run `setup()` and approve access. It uses the linked Sheet or creates one for a standalone project. Open **Execution log** and click the logged Sheet URL.
3. In **Project Settings → Script Properties**, add `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Never put the Key Secret in code. Fee defaults to **₹100**; optionally set `MARATHON_AMOUNT_PAISE` (`10000` = ₹100).
4. Run `authorizeRazorpayConnection()` and approve access.
5. Deploy as a **Web app**, running as **Me**, accessible to **Anyone**. Test with Razorpay test keys first.

Only verified, captured payments become `Paid`. No webhook is configured; reconcile in Razorpay if someone pays but closes the page before verification completes.
