import 'package:flutter/material.dart';

const improved = false;

void main() => runApp(const StudioTimes());

class StudioTimes extends StatefulWidget {
  const StudioTimes({super.key});

  @override
  State<StudioTimes> createState() => _StudioTimesState();
}

class _StudioTimesState extends State<StudioTimes> {
  bool open = false;

  @override
  Widget build(BuildContext context) {
    const green = Color(0xff214838);
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: green, scaffoldBackgroundColor: const Color(0xffedf1e8)),
      home: Scaffold(
        appBar: AppBar(title: const Text('Studio Times')),
        body: SafeArea(
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 460),
              child: ListView(
                padding: const EdgeInsets.all(24),
                children: [
                  Text('Make time to make things.', style: Theme.of(context).textTheme.headlineLarge),
                  const SizedBox(height: 8),
                  const Text('Small workshops at Pine Studio.'),
                  const SizedBox(height: 24),
                  Card(
                    color: const Color(0xfffffdf6),
                    child: Padding(
                      padding: const EdgeInsets.all(18),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text('SATURDAY · 10:00–12:00'),
                          Text('Botanical sketchbook', style: Theme.of(context).textTheme.titleLarge),
                          const Text('Bring a pencil. Materials are provided.'),
                          const SizedBox(height: 12),
                          FilledButton(
                            onPressed: () => setState(() => open = !open),
                            child: Text(open ? 'Hide booking details' : 'Show booking details'),
                          ),
                          if (open) ...[
                            const SizedBox(height: 8),
                            const Text(improved ? '2 seats left' : 'Open for booking'),
                            const Text('All levels welcome · \$24 per seat'),
                          ],
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
