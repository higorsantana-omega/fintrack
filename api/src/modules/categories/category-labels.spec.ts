import { CATEGORY_LABELS as WEB_LABELS } from '../../../../web/src/view/constants/CategoryConstants';
import { buildDefaultCategories } from './categories.constants';
import { CATEGORY_LABELS, getCategoryName } from './category-labels';

describe('CATEGORY_LABELS', () => {
  it('names every category a new user gets', () => {
    const unnamed = buildDefaultCategories()
      .map(({ key }) => key)
      .filter((key) => !CATEGORY_LABELS[key]);

    expect(unnamed).toEqual([]);
  });

  it('is the same list the site shows', () => {
    expect(CATEGORY_LABELS).toEqual(WEB_LABELS);
  });
});

describe('getCategoryName', () => {
  it('gives the label of a default category and the typed name of an own one', () => {
    expect(getCategoryName({ key: 'supermarket', name: 'Supermarket' })).toBe(
      'Supermercado',
    );
    expect(getCategoryName({ key: null, name: 'Churrasco' })).toBe('Churrasco');
  });
});
