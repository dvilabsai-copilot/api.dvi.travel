type AvailabilityFlag = boolean | string | null | undefined;

type HotelDropdownAvailability = {
  hotelStayCompleteStayBookable?: AvailabilityFlag;
  hotelStayIsSelectable?: AvailabilityFlag;
  completeStayBookable?: AvailabilityFlag;
  isSelectable?: AvailabilityFlag;
  isBookable?: AvailabilityFlag;
};

/** The hotel picker uses property availability, which can span different room rates. */
export function isHotelDropdownBookable(row: HotelDropdownAvailability): boolean {
  const flag = (value: AvailabilityFlag): boolean | undefined =>
    value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined;

  const propertyBookable = flag(row.hotelStayCompleteStayBookable);
  if (propertyBookable !== undefined) {
    return propertyBookable && flag(row.hotelStayIsSelectable) !== false;
  }
  return flag(row.completeStayBookable) === true &&
    flag(row.isSelectable) !== false && flag(row.isBookable) !== false;
}
