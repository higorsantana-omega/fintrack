import { WishlistService } from '../../wishlist/wishlist.service';
import { formatDay } from '../days';
import { NamedRecord, getFullName, toReference } from '../names';
import { ToolReply } from '../tool';

type ItemView = Awaited<ReturnType<WishlistService['findItems']>>[number];
type LinkView = ItemView['links'][number];
export type ItemRecord = ItemView & { detail: string };
export type Names = {
  lists: Awaited<ReturnType<WishlistService['findLists']>>;
  categories: NamedRecord[];
};

export const getListName = (
  { wishlistId }: Pick<ItemView, 'wishlistId'>,
  lists: Names['lists'],
) => lists.find(({ id }) => id === wishlistId).name;

export const getCategoryLabel = (categoryId: string, { categories }: Names) =>
  getFullName(categories.find(({ id }) => id === categoryId));

export const toListReply = ({ id, name }: { id: string; name: string }) => ({
  ref: toReference('wishlist', id),
  name,
});

export function toItemReply(item: ItemView, names: Names) {
  return {
    ref: toReference('wishlist_item', item.id),
    name: item.name,
    status: item.status,
    wishlist: getListName(item, names.lists),
    category: item.category && getCategoryLabel(item.category.id, names),
    planned_month: item.plannedMonth,
    planned_day: item.plannedDay,
    next_reminder: item.nextReminder && formatDay(item.nextReminder),
    ...(item.status === 'PURCHASED' && {
      paid_value: item.paidValue,
      paid_date: item.paidDate && formatDay(item.paidDate),
    }),
    lowest_price: item.lowestPrice && {
      value: item.lowestPrice.value,
      store_name: item.lowestPrice.storeName,
    },
    links: item.links.map(toLinkReply),
  };
}

/** The item with the whole price history of its links. */
export const toItemDetailReply = (item: ItemView, names: Names) => ({
  ...toItemReply(item, names),
  links: item.links.map(toLinkDetailReply),
});

export const toLinkDetailReply = (link: LinkView) => ({
  ...toLinkReply(link),
  prices: link.prices.map(toPriceReply),
});

export const toLinkReply = (link: LinkView) => ({
  ref: toReference('wishlist_link', link.id),
  store_name: link.storeName,
  url: link.url,
  current_price: link.prices.map(toPriceReply).pop() ?? null,
  change_since_first_price: link.variation,
});

export const toPriceReply = (price: LinkView['prices'][number]) => ({
  ref: toReference('wishlist_price', price.id),
  value: price.value,
  date: formatDay(price.recordedOn),
});

export const toMissingPriceReply = (
  item: ItemRecord,
  link: LinkView,
  price: number,
): ToolReply => ({
  status: 'done',
  message: `Só a primeira parte foi gravada. O link está salvo, mas o preço não foi registrado. Não crie o link de novo: chame save_wishlist_link com action=edit, record_to_edit=${toReference(
    'wishlist_link',
    link.id,
  )} e price.`,
  link: { item: item.name, ...toLinkReply(link) },
  missing: `Registrar o preço de hoje: ${price}.`,
});
