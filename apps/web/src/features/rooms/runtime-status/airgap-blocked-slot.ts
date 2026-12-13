import type { ComponentType } from "react";

let registeredCard: ComponentType | null = null;

export function registerAirgapCloudBlockedCard(component: ComponentType): void {
  registeredCard = component;
}

export function getAirgapCloudBlockedCard(): ComponentType | null {
  return registeredCard;
}
