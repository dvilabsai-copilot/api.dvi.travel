/** Routes used by Operation pages. New API routes require an explicit entry. */
const routes: Array<[string, RegExp]> = [
  ['GET', /^\/hotels(?:\/(?:options|categories|meta\/(?:countries|states(?:\/\d+)?|cities(?:\/\d+)?|gst\/(?:types|percentages))|inbuilt-amenities|derived\/cities-by-state|code|room-types|meal-types|rooms\/pref-for|axisrooms(?:\/attempted|\/\d+\/preview)?))?$/],
  ['POST', /^\/hotels$/],
  ['POST', /^\/hotels\/(?:rooms|reviews|meal-pricebook\/\d+)$/],
  ['GET', /^\/hotels\/\d+(?:\/(?:roomtypes|room-types|gallery|rooms(?:\/\d+\/(?:rateplans|availability\/range-view))?|amenities(?:\/\d+\/detail)?|pricebook(?:\/range-view)?|price-book|meal-pricebook\/range-view|reviews))?$/],
  ['PATCH', /^\/hotels\/\d+(?:\/(?:gallery\/\d+\/primary|rooms\/\d+|amenities\/\d+|pricebook|reviews\/\d+))?$/],
  ['POST', /^\/hotels\/\d+\/(?:gallery|rooms(?:\/bulk|\/pricebook\/bulk|\/\d+\/(?:availability|gallery|pricebook))?|amenities(?:\/bulk|\/\d+\/pricebook)?|pricebook|meal-pricebook|reviews|feedback)$/],
  ['DELETE', /^\/hotels\/\d+(?:\/(?:gallery\/\d+|rooms\/\d+|amenities\/\d+|reviews\/\d+))?$/],
  ['GET', /^\/hotels\/tbo-master(?:\/bulk\/export|\/[^/]+(?:\/gallery|\/room-gallery)?)?$/],
  ['POST', /^\/hotels\/tbo-master\/(?:bulk\/import|[^/]+\/(?:gallery|room-gallery|price-preview))$/],
  ['PATCH', /^\/hotels\/tbo-master\/[^/]+(?:\/priority|\/gallery\/\d+\/primary)?$/],
  ['DELETE', /^\/hotels\/tbo-master\/[^/]+\/gallery\/\d+$/],
  ['GET', /^\/vendors(?:\/(?:\d+(?:\/(?:vehicle-types|vehicle-type-costs|vehicles|pricebook\/(?:local|outstation)(?:\/(?:form-rows|preview))?|pricebook\/one-way(?:\/options)?|local-pricebook|outstation-pricebook|permit-costs|outstation-km-limits|vehicle-extra-costs|local-km-limits|branches))?|options|dropdowns\/(?:roles|countries|states|cities|gst-types|gst-percents)))?$/],
  ['POST', /^\/vendors(?:\/\d+\/(?:vehicle-types|vehicle-type-costs|vehicles|pricebook\/(?:local|outstation|one-way)|local-pricebook|outstation-pricebook|permit-costs|outstation-km-limits|vehicle-extra-costs|local-km-limits|branches|status-toggle)|\/vehicles\/\d+\/status-toggle)?$/],
  ['PUT', /^\/vendors\/(?:\d+|vehicles\/\d+|branches\/\d+|\d+\/pricebook\/one-way\/\d+)$/],
  ['PATCH', /^\/vendors\/(?:\d+|\d+\/vehicle-type-costs\/\d+)$/],
  ['DELETE', /^\/vendors\/(?:\d+|vehicles\/\d+|branches\/\d+|\d+\/(?:vehicle-type-costs\/\d+|pricebook\/one-way\/\d+|permit-costs|local-km-limits\/\d+|outstation-km-limits\/\d+))$/],
  ['GET', /^\/drivers(?:\/(?:lookups|\d+(?:\/documents|\/reviews)?))?$/],
  ['POST', /^\/drivers(?:\/\d+\/(?:documents|reviews))?$/],
  ['PUT', /^\/drivers\/(?:\d+(?:\/basic|\/cost)?|reviews\/\d+)$/],
  ['PATCH', /^\/drivers\/\d+\/status$/],
  ['DELETE', /^\/drivers\/(?:\d+|reviews\/\d+)$/],
  ['GET', /^\/vehicle-types(?:\/(?:check-title|\d+))?$/],
  ['POST', /^\/vehicle-types$/],
  ['PUT', /^\/vehicle-types\/\d+$/],
  ['DELETE', /^\/vehicle-types\/\d+$/],
  ['GET', /^\/vehicle-availability(?:\/(?:availability-resources|availability-periods|vendors|vendor-branches|vehicle-types|agents|locations|location-meta|vendor-vehicle-types|vehicles-for-assign|drivers-for-assign|allocation-vehicles|allocation-drivers|check-vehicle-duplication|customer-name))?$/],
  ['POST', /^\/vehicle-availability\/(?:availability-periods(?:\/cancel)?|vehicles|drivers|assign-vehicle|unassign-driver|reassign-driver)$/],
  ['GET', /^\/vendor-bank-details\/\d+$/],
  ['POST', /^\/vendor-bank-details\/(?:\d+\/requests|requests\/\d+\/(?:approve|reject))$/],
  ['GET', /^\/(?:hotel-amenities(?:\/\d+)?|pricebook|dropdowns(?:\/[^/]+)?|locations(?:\/[^/]+)?|states|cities|dvi\/(?:states|cities)|json\/(?:searchhotel|searchroomtype)|meta(?:\/[^/]+)?|hotel-categories(?:\/[^/]+)?)$/],
  ['POST', /^\/(?:hotel-amenities(?:\/bulk)?|hotel-meal-pricebook|hotel-amenities-pricebook)$/],
  ['GET', /^\/itineraries\/(?:confirmed(?:\/(?:agents|locations|\d+(?:\/guides|\/pluck-card-data)?))?|details\/[^/]+|edit\/\d+)$/],
  ['GET', /^\/daily-moment-tracker(?:\/day-view\/\d+)?$/],
];

export function canOperationAccessApi(method: string, requestPath: string): boolean {
  const path = requestPath.split('?')[0].replace(/^\/api\/v1(?=\/|$)/, '') || '/';
  const verb = method.toUpperCase();
  return routes.some(([allowedVerb, pattern]) => allowedVerb === verb && pattern.test(path));
}
