// Virtua calls a function child again on its own re-renders, which would hand
// the memoized list items fresh elements. Reuse this render's elements instead.
export function renderedOncePerRender<Row, Element>(
  render: (row: Row, index: number) => Element,
) {
  const elements = new Map<number, Element>();
  return (row: Row, index: number) => {
    let element = elements.get(index);
    if (element === undefined) {
      element = render(row, index);
      elements.set(index, element);
    }
    return element;
  };
}
