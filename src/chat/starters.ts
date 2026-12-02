// The cards on the chat's first screen. A shop can write its own (shops.json: "starters"). Without them they are made from its
// services: four useful first questions (a specific time, the soonest time, the weekend, the price list), or, for a shop with one
// service, a single information card with that service's name, minutes and price.
import { serviceName, servicePrice } from "../core/shops";
import type { Lang, ServiceInfo, ShopInfo } from "../core/types";
import { messages } from "./messages";
import type { StarterView } from "./views";

/** "一對一服務・60 分鐘・NT$ 800": taken from the service itself, so a card can never show another price than the booking does. */
const serviceSummary = (service: ServiceInfo, lang: Lang): string => messages[lang].serviceLine({ name: serviceName(service, lang), durationMinutes: service.durationMinutes, price: servicePrice(service, lang) });

export function starterCards(shop: ShopInfo, lang: Lang): StarterView[] {
  const only = shop.services.length === 1 ? shop.services[0]! : undefined;
  if (shop.starters?.length) {
    return shop.starters.map((card) => {
      // Only an information card of a one-service shop can be without text: the service fills it in.
      const text = (lang === "en" ? (card.textEn ?? card.text) : card.text) ?? (only ? serviceSummary(only, lang) : "");
      return { title: lang === "en" ? (card.titleEn ?? card.title) : card.title, text, ...(card.info ? { info: true } : {}) };
    });
  }
  if (only) return [{ title: lang === "en" ? "Service & price" : "服務與價格", text: serviceSummary(only, lang), info: true }];
  const service = (index: number): string => serviceName(shop.services[Math.min(index, shop.services.length - 1)]!, lang);
  if (lang === "en") {
    return [
      { title: "Check availability", text: `Is there a free slot for ${service(0)} this Saturday at 2pm?` },
      { title: "Earliest time", text: `What's the earliest time for ${service(1)}?` },
      { title: "Weekend afternoon", text: `Any free time this weekend afternoon? I'd like to book ${service(2)}` },
      { title: "Services & prices", text: "What services and prices do you have?" },
    ];
  }
  return [
    { title: "查詢空檔", text: `我想預約這週六下午 2 點的${service(0)}，有空檔嗎？` },
    { title: "最快時段", text: `最快什麼時候可以預約${service(1)}？` },
    { title: "週末下午", text: `這個週末下午有空檔嗎？想預約${service(2)}` },
    { title: "服務與價格", text: "有哪些服務和價格？" },
  ];
}
