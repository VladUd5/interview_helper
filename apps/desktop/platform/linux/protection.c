#include <display-affinity.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <X11/Xatom.h>
#include <X11/extensions/shape.h>

static int (*original_handler)(Display *, XErrorEvent *);
static int saw_x_error;

static int record_x_error(Display *display, XErrorEvent *event) {
    (void)display;
    (void)event;
    saw_x_error = 1;
    return 0;
}

static int is_managed(Display *display, Window window) {
    Atom type;
    int format;
    unsigned long count, remainder;
    unsigned char *data = NULL;
    Atom property = XInternAtom(display, "WM_STATE", False);
    int status = XGetWindowProperty(display, window, property, 0, 2, False, property,
                                    &type, &format, &count, &remainder, &data);
    if (data) XFree(data);
    return status == Success && type == property && format == 32 && count == 2 && remainder == 0;
}

static int has_exact_exclusion(Display *display, Window window) {
    Atom actual_type;
    int format;
    unsigned long count, remainder;
    unsigned char *data = NULL;
    Atom property = XInternAtom(display, "_DISPLAY_AFFINITY", False);
    int status = XGetWindowProperty(display, window, property, 0, 1, False, XA_CARDINAL,
                                    &actual_type, &format, &count, &remainder, &data);
    int valid = status == Success && data && actual_type == XA_CARDINAL && format == 32 &&
                count == 1 && remainder == 0 && *(const unsigned long *)data == DA_EXCLUDEFROMCAPTURE;
    if (data) XFree(data);
    return valid;
}

static int input_shape(Display *display, Window window, const char *action) {
    int event_base, error_base, major, minor;
    if (!XShapeQueryExtension(display, &event_base, &error_base) ||
        !XShapeQueryVersion(display, &major, &minor) ||
        major < 1 || (major == 1 && minor < 1)) return 0;
    if (!strcmp(action, "input-check")) return 1;

    int enable = !strcmp(action, "input-on");
    if (enable)
        XShapeCombineRectangles(display, window, ShapeInput, 0, 0, NULL, 0, ShapeSet, Unsorted);
    else
        XShapeCombineMask(display, window, ShapeInput, 0, 0, None, ShapeSet);
    XSync(display, False);
    int count = -1, ordering;
    XRectangle *rectangles = XShapeGetRectangles(display, window, ShapeInput, &count, &ordering);
    if (rectangles) XFree(rectangles);
    int valid = !saw_x_error && (enable ? count == 0 : count > 0);
    /* Fail open for pointer input if enabling could not be verified. */
    if (enable && !valid) {
        XShapeCombineMask(display, window, ShapeInput, 0, 0, None, ShapeSet);
        XSync(display, False);
    }
    return valid;
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    int input = !strcmp(argv[1], "input-check") || !strcmp(argv[1], "input-on") ||
                !strcmp(argv[1], "input-off");
    if (!input && strcmp(argv[1], "apply") && strcmp(argv[1], "check")) return 2;
    char *tail;
    errno = 0;
    Window window = strtoul(argv[2], &tail, 16);
    if (errno || !window || *tail || window > 0xfffffffful) return 2;

    Display *display = XOpenDisplay(NULL);
    if (!display) return 1;
    original_handler = XSetErrorHandler(record_x_error);
    XWindowAttributes attributes;
    int valid = XGetWindowAttributes(display, window, &attributes);
    /* Recovery must also work while the WM is unmapping/reconfiguring us. */
    if (strcmp(argv[1], "input-off"))
        valid = valid && attributes.map_state == IsViewable && !attributes.override_redirect &&
                is_managed(display, window) && da_client_window(display, window) == window;
    if (input) {
        valid = valid && input_shape(display, window, argv[1]);
    } else {
        valid = valid && da_server_supported(display) && da_compositor_supported(display);
        if (valid && !strcmp(argv[1], "apply"))
            valid = da_set_window_affinity(display, window, DA_EXCLUDEFROMCAPTURE) == 0;
        valid = valid && has_exact_exclusion(display, window);
    }
    XSync(display, False);
    XSetErrorHandler(original_handler);
    XCloseDisplay(display);
    return valid && !saw_x_error ? 0 : 1;
}
