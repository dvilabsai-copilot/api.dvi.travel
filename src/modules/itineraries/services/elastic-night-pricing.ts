import type { HotelSelectionGroupView, HotelSelectionSelectedView } from '../utils/hotel-selection-view-state.util';
import type { NightPriceComparison, NightRoutePlan } from './elastic-contract';

type HotelPackage = { amount: number; nights: Map<string, HotelSelectionSelectedView> };
type Costs = { totalHotelAmount?: unknown; totalVehicleAmount?: unknown };

function cents(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : undefined;
}

function pricedPackage(group: HotelSelectionGroupView | undefined): HotelPackage | undefined {
  if (group?.selectionStatus !== 'SELECTED' || !group.routes.length) return;
  // The selection view reconciles the authoritative stay total separately
  // from its route cards. A repeated display rate must not replace that total.
  const amount = cents(group.totalAmount);
  if (!amount) return;
  const nights = new Map<string, HotelSelectionSelectedView>();
  for (const route of group.routes) {
    const rate = route.selected;
    const payable = cents(rate?.pricePerNight);
    const date = route.routeDate.slice(0, 10);
    if (route.selectionStatus !== 'SELECTED' || !rate || !payable || !/^\d{4}-\d{2}-\d{2}$/.test(date) || nights.has(date)) return;
    nights.set(date, rate);
  }
  return { amount, nights };
}

function sameHotelRate(previous: HotelSelectionSelectedView, revised: HotelSelectionSelectedView) {
  const normalize = (value: string | null) => value?.trim().toLowerCase();
  const beforeCode = normalize(previous.providerHotelCode ?? previous.hotelCode);
  const afterCode = normalize(revised.providerHotelCode ?? revised.hotelCode);
  const room = normalize(previous.roomType);
  const meal = normalize(previous.mealPlan);
  const mixedRooms = (rate: HotelSelectionSelectedView) =>
    Array.isArray(rate.selectedPriceSnapshot?.roomTypeBreakdown) && rate.selectedPriceSnapshot.roomTypeBreakdown.length > 0;
  return !!previous.provider && normalize(previous.provider) === normalize(revised.provider) &&
    ((!!beforeCode && beforeCode === afterCode) ||
      (!!previous.canonicalHotelId && previous.canonicalHotelId === revised.canonicalHotelId)) &&
    !!room && room === normalize(revised.roomType) && !!meal && meal === normalize(revised.mealPlan) &&
    !mixedRooms(previous) && !mixedRooms(revised);
}

function matchesPackage(previous: HotelPackage, revised: HotelPackage, added: string, routePlan: NightRoutePlan) {
  const retainedDates = routePlan.routes.filter(route => !route.added).map(route => route.date);
  if (previous.nights.size !== revised.nights.size - 1) return false;
  return [...revised.nights].every(([date, selected]) => {
    if (date === added) return true;
    if (!retainedDates.includes(date)) return false;
    const priorDate = date < added ? date : new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
    const prior = previous.nights.get(priorDate);
    return !!prior && sameHotelRate(prior, selected);
  });
}

export function buildNightPriceComparison(
  routePlan: NightRoutePlan,
  beforeCosts: Costs | undefined,
  afterCosts: Costs,
  beforeGroups: HotelSelectionGroupView[],
  afterGroup: HotelSelectionGroupView | undefined,
  beforeGroupType?: number | null,
): NightPriceComparison | undefined {
  const beforeVehicle = cents(beforeCosts?.totalVehicleAmount);
  const afterVehicle = cents(afterCosts.totalVehicleAmount);
  const vehicle = beforeVehicle !== undefined && afterVehicle !== undefined
    ? { before: beforeVehicle / 100, after: afterVehicle / 100 } : undefined;
  const addedDate = routePlan.routes.find(route => route.added)?.date;
  const revised = pricedPackage(afterGroup);
  const added = addedDate && revised?.nights.get(addedDate);
  const addedAmount = added && cents(added.pricePerNight);
  let hotel: NightPriceComparison['hotel'];
  if (addedDate && revised && added && addedAmount && revised.amount === cents(afterCosts.totalHotelAmount)) {
    const matching = beforeGroups.flatMap(group => {
      const previous = pricedPackage(group);
      return previous && matchesPackage(previous, revised, addedDate, routePlan)
        ? [{ groupType: group.groupType, amount: previous.amount }] : [];
    });
    const preferred = matching.find(group => group.groupType === beforeGroupType);
    const identicalPrices = matching.every(group => group.amount === matching[0]?.amount);
    const before = preferred?.amount ?? (identicalPrices ? matching[0]?.amount : undefined);
    hotel = {
      after: revised.amount / 100,
      ...(before !== undefined && { before: before / 100 }),
      addedNight: { date: addedDate, name: added.hotelName ?? 'Hotel', amount: addedAmount / 100 },
    };
  }
  if (hotel || vehicle) return { ...(hotel && { hotel }), ...(vehicle && { vehicle }) };
}
