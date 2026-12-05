export interface BadgeOption { id: string; mechanism: string; label: string; icon: string; connectorIds: string[]; match: unknown }
export interface BadgePlacement { gapBelow: number; gapAboveWhenBoundaryEvent: number; height: number; charWidth: number; paddingX: number; gap: number; clearance: number; iconWidth: number; slots: string[] }
export interface Rect { x: number; y: number; width: number; height: number }
export interface Placed { slot: string; rect: Rect; conflicts: number; position: { top: number; left: number } }
export interface DiagramGeometry { shapes: Map<string, { rect: Rect; container: boolean }>; edges: { x: number; y: number }[][]; labels: Rect[] }
export interface BadgeVocabulary { options: BadgeOption[]; placement: BadgePlacement }
export interface Implementation { id: string; name: string; optionId: string; label: string; mechanism: string; icon: string; hasBoundary: boolean }
export function buildVocabulary(optionsFile: unknown, layoutConfig: unknown, profile?: string | string[]): BadgeVocabulary;
export function implementationsOf(xml: string, vocabulary: BadgeVocabulary): Implementation[];
export function badgePosition(hasBoundary: boolean, placement: BadgePlacement): { top?: number; bottom?: number; left?: number; right?: number };
export function diagramGeometry(xml: string): DiagramGeometry;
export function slotRect(slot: string, task: Rect, badgeWidth: number, placement: BadgePlacement): Rect;
export function badgeWidth(label: string, placement: BadgePlacement, icon?: string): number;
export function placeBadges(xml: string, implementations: Implementation[], placement: BadgePlacement): Record<string, Placed>;
export function legendOf(implementations: Implementation[], vocabulary: BadgeVocabulary): string[];
export function addBadges(viewer: unknown, xml: string, vocabulary: BadgeVocabulary, makeBadge: (item: Implementation) => HTMLElement): string[];
export function badgeInnerHtml(item: { label: string; icon?: string }): string;
