import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

export function Row({ title, children, more, defer = false }: { title: string; children: ReactNode; more?: string | null; defer?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const [near, setNear] = useState(!defer || typeof IntersectionObserver === "undefined");
  const [edges, setEdges] = useState({ start: true, end: true });
  const ready = !defer || near;
  useEffect(() => {
    const el = section.current;
    if (!defer || near || !el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setNear(true);
        observer.disconnect();
      }
    }, { rootMargin: "700px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [defer, near]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !ready) return;
    const update = () => {
      const start = el.scrollLeft < 8;
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 8;
      setEdges(previous => previous.start === start && previous.end === end ? previous : { start, end });
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(el);
    Array.from(el.children).forEach(child => observer?.observe(child));
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [ready, children]);
  const scroll = (dir: -1 | 1) => {
    const el = ref.current;
    if (el) el.scrollBy({
      left: dir * el.clientWidth * 0.85,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  };
  return (
    <section ref={section} className="group/row row-cv row-reveal relative">
      <div className="mb-2.5 flex items-center justify-between px-5 md:px-10">
        <h2 className="text-lg font-bold tracking-tight md:text-[22px]">{title}</h2>
        {more && (
          <Link to={more} className="flex items-center gap-0.5 text-sm font-semibold text-bone-mute transition hover:text-bone">
            See all <ChevronRight size={16} />
          </Link>
        )}
      </div>
      <div className="relative">
        <div ref={ref} className="no-scrollbar snap-row flex gap-3 overflow-x-auto scroll-smooth px-5 pb-3 pt-1 md:gap-4 md:px-10">
          {ready ? children : <div aria-hidden="true" className="h-[227px] shrink-0 sm:h-[270px] md:h-[318px]" />}
        </div>
        <button disabled={!ready || edges.start} aria-label="Scroll left" onClick={() => scroll(-1)} className="absolute left-3 top-[40%] hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/70 opacity-0 transition hover:bg-black group-hover/row:opacity-100 focus-visible:opacity-100 disabled:invisible md:flex">
          <ChevronLeft size={22} />
        </button>
        <button disabled={!ready || edges.end} aria-label="Scroll right" onClick={() => scroll(1)} className="absolute right-3 top-[40%] hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/70 opacity-0 transition hover:bg-black group-hover/row:opacity-100 focus-visible:opacity-100 disabled:invisible md:flex">
          <ChevronRight size={22} />
        </button>
      </div>
    </section>
  );
}
