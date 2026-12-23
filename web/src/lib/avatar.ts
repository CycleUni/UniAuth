import { initialOf } from "./names";

/**
 * The person's picture, or the first character of their name when there is none. The character also stands there until the picture has
 * loaded, so one that fails (gone, offline, a host the page policy does not list) needs no handling. Safe to call again with new data.
 */
export function drawAvatar(box: HTMLElement, name: string, url: string | null | undefined): void {
  if (url && box.dataset.url === url && box.querySelector("img")) return;
  box.textContent = initialOf(name);
  if (!url) return void delete box.dataset.url;
  box.dataset.url = url;
  const img = document.createElement("img");
  img.alt = ""; // decorative: the name stands beside it
  img.referrerPolicy = "no-referrer"; // before src: Google refuses some requests that carry a referrer
  img.addEventListener("load", () => {
    if (box.dataset.url === url) box.replaceChildren(img); // unless another picture was asked for meanwhile
  });
  img.src = url;
}
