/** API surfaces used by the Operation navigation. Keep this list narrow. */
export function canOperationAccessApi(method: string, requestPath: string): boolean {
  const path = requestPath.split('?')[0].replace(/^\/api\/v1(?=\/|$)/, '') || '/';
  // Master synchronization is an administrative job outside the hotel pages.
  if (/^\/hotels\/sync(?:\/|$)/.test(path)) {
    return false;
  }
  const managed = [
    '/hotels',
    '/hotel-amenities',
    '/hotel-meal-pricebook',
    '/hotel-amenities-pricebook',
    '/pricebook',
    '/vendors',
    '/vendor-bank-details',
    '/drivers',
    '/vehicle-types',
    '/vehicle-availability',
  ];
  if (managed.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) {
    return true;
  }

  if (method.toUpperCase() !== 'GET') return false;
  const lookups = ['/dropdowns', '/locations', '/states', '/cities', '/dvi', '/json', '/meta', '/hotel-categories'];
  if (lookups.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) {
    return true;
  }

  return /^\/itineraries\/(confirmed|details|edit)(\/|$)/.test(path) ||
    path === '/daily-moment-tracker' ||
    /^\/daily-moment-tracker\/day-view\//.test(path);
}
