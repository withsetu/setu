/** The Qudito app icon: the Q and its orange corner piece on a brown tile. The colors belong to the
 *  logo artwork, so they are fixed here rather than bound to `--primary`. Hidden from screen
 *  readers: it is meant to sit beside visible text that names Qudito. */
export function QuditoMark({ size }: { size: number }) {
  return (
    <svg
      viewBox="0 0 512 512"
      width={size}
      height={size}
      aria-hidden
      data-slot="qudito-mark"
    >
      <rect width="512" height="512" rx="116" fill="#2b1a14" />
      <g transform="translate(73.98 73.98) scale(5.8246)">
        <path
          fill="#fbf3ee"
          d="M21 4H35C44.39 4 52 11.61 52 21V31.5H40.5V23C40.5 18.86 37.14 15.5 33 15.5H23C18.86 15.5 15.5 18.86 15.5 23V33C15.5 37.14 18.86 40.5 23 40.5H31.5V52H21C11.61 52 4 44.39 4 35V21C4 11.61 11.61 4 21 4Z"
        />
        <path
          fill="#ff6b35"
          d="M35.5 35.5H58.5C58.5 48.2 48.2 58.5 35.5 58.5V35.5Z"
        />
      </g>
    </svg>
  )
}
