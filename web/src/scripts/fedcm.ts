// Where the sign-in window a browser opens for FedCM ends (`login_url`, api/src/routes/fedcm.ts): tell the browser that somebody is
// signed in now and close the window; the browser then asks for the account again. Reached any other way, it is just the account page.
import { closeFedcmWindow } from "../lib/fedcm";
import { goto } from "../lib/session";

closeFedcmWindow();
setTimeout(() => goto("/account"), 1000); // still here: an ordinary tab
