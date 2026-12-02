// The cards on the chat's first screen. A shop can write its own (shops.json: "starters"); without them they are made from its
// services, so every shop gets the same four useful first questions: a specific time, the soonest time, the weekend, the price list.
import { serviceName } from "../core/shops";
import type { Lang, ShopInfo } from "../core/types";

export interface StarterCard {
  title: string;
  /** The sentence that is sent when the card is tapped. */
  text: string;
}

export function starterCards(shop: ShopInfo, lang: Lang): StarterCard[] {
  if (shop.starters?.length) return shop.starters.map((card) => (lang === "en" ? { title: card.titleEn ?? card.title, text: card.textEn ?? card.text } : { title: card.title, text: card.text }));
  const service = (index: number): string => serviceName(shop.services[Math.min(index, shop.services.length - 1)]!, lang);
  if (lang === "en") {
    return [
      { title: "Check availability", text: `Is there a free slot for ${service(0)} this Saturday at 2pm?` },
      { title: "Earliest time", text: `What's the earliest time for ${service(1)}?` },
      { title: "Weekend afternoon", text: `Any free time this weekend afternoon? I'd like ${service(2)}` },
      { title: "Services & prices", text: "What services and prices do you have?" },
    ];
  }
  return [
    { title: "查詢空檔", text: `我想預約這週六下午 2 點${service(0)}，有空檔嗎？` },
    { title: "最快時段", text: `最快什麼時候可以${service(1)}？` },
    { title: "週末下午", text: `這個週末下午有空檔嗎？想${service(2)}` },
    { title: "服務與價格", text: "有哪些服務和價格？" },
  ];
}
